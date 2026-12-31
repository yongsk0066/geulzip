//! TrueType WOFF2 worker for subsetting, shard coverage and output audits.
mod audit;
mod hb;
mod planner;
mod variable;

#[cfg(test)]
mod tests;
use anyhow::{Context, Result, ensure};
use rayon::prelude::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Write},
    path::Path,
};
use ttf_parser::{Face, OutlineBuilder};

fn sha(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}
fn string(v: &Value) -> Result<&str> {
    v.as_str().context("expected string")
}
fn atomic(path: &Path, data: &[u8]) -> Result<()> {
    let mut f = tempfile::NamedTempFile::new_in(path.parent().context("path")?)?;
    f.write_all(data)?;
    f.persist(path)?;
    Ok(())
}
fn ranges(set: &BTreeSet<u32>) -> String {
    let mut runs: Vec<(u32, u32)> = vec![];
    for &c in set {
        if matches!(c, 0x200b..=0x200d | 0x2060 | 0xfeff) {
            continue;
        }
        if let Some((_, end)) = runs.last_mut()
            && c == *end + 1
        {
            *end = c
        } else {
            runs.push((c, c))
        }
    }
    runs.into_iter()
        .map(|(a, b)| {
            if a == b {
                format!("U+{a:X}")
            } else {
                format!("U+{a:X}-{b:X}")
            }
        })
        .collect::<Vec<_>>()
        .join(",")
}
fn u16at(b: &[u8], i: usize) -> usize {
    u16::from_be_bytes([b[i], b[i + 1]]) as usize
}
fn u32at(b: &[u8], i: usize) -> usize {
    u32::from_be_bytes(b[i..i + 4].try_into().unwrap()) as usize
}
// Only invoked on HarfBuzz output. Rebuild name storage without touching shared strings.
// The WOFF2 encoder normalizes table offsets and recalculates SFNT checksums.
fn rename(data: &mut Vec<u8>, key: &str, w: &str) -> Result<()> {
    let i = (0..u16at(data, 4))
        .map(|n| 12 + n * 16)
        .find(|&i| &data[i..i + 4] == b"name")
        .context("name")?;
    let start = u32at(data, i + 8);
    let t = &data[start..start + u32at(data, i + 12)];
    ensure!(u16at(t, 0) == 0, "unsupported name format");
    let base = u16at(t, 4);
    let mut names = t[..base].to_vec();
    let family = format!("Geulzip-{}", &key[..18]);
    let mut offsets = BTreeMap::new();
    for n in 0..u16at(t, 2) {
        let p = 6 + 12 * n;
        let pos = base + u16at(t, p + 10);
        let s = match u16at(t, p + 6) {
            1 | 16 | 21 | 25 => Some(family.clone()),
            3 | 6 => Some(format!("{family}-{w}")),
            4 | 18 => Some(format!("{family} {w}")),
            _ => None,
        };
        let bytes = match s {
            Some(v) => match u16at(t, p) {
                0 | 3 => v.encode_utf16().flat_map(u16::to_be_bytes).collect(),
                1 => v.into_bytes(),
                _ => anyhow::bail!("unsupported encoding"),
            },
            None => t[pos..pos + u16at(t, p + 8)].to_vec(),
        };
        let len = u16::try_from(bytes.len())?;
        let off = *offsets.entry(bytes.clone()).or_insert_with(|| {
            let x = names.len() - base;
            names.extend(bytes);
            x
        });
        names[p + 8..p + 10].copy_from_slice(&len.to_be_bytes());
        names[p + 10..p + 12].copy_from_slice(&u16::try_from(off)?.to_be_bytes());
    }
    let off = data.len().next_multiple_of(4);
    data.resize(off, 0);
    data[i + 8..i + 12].copy_from_slice(&u32::try_from(off)?.to_be_bytes());
    data[i + 12..i + 16].copy_from_slice(&u32::try_from(names.len())?.to_be_bytes());
    data.extend(names);
    Ok(())
}
#[derive(Default, PartialEq)]
struct Outline(Vec<f32>);
impl OutlineBuilder for Outline {
    fn move_to(&mut self, x: f32, y: f32) {
        self.0.extend([1., x, y]);
    }
    fn line_to(&mut self, x: f32, y: f32) {
        self.0.extend([2., x, y]);
    }
    fn quad_to(&mut self, a: f32, b: f32, x: f32, y: f32) {
        self.0.extend([3., a, b, x, y]);
    }
    fn curve_to(&mut self, a: f32, b: f32, c: f32, d: f32, x: f32, y: f32) {
        self.0.extend([4., a, b, c, d, x, y]);
    }
    fn close(&mut self) {
        self.0.push(5.);
    }
}
fn glyph(face: &Face, c: char) -> Result<(u16, Outline)> {
    let id = face
        .glyph_index(c)
        .with_context(|| format!("missing glyph U+{:04X}", c as u32))?;
    by_id(face, id)
}

fn by_id(face: &Face, id: ttf_parser::GlyphId) -> Result<(u16, Outline)> {
    ensure!(
        id.0 != 0 && id.0 < face.number_of_glyphs(),
        "missing or invalid glyph {}",
        id.0
    );
    let mut pen = Outline::default();
    face.outline_glyph(id, &mut pen);
    Ok((
        face.glyph_hor_advance(id)
            .context("missing horizontal advance")?,
        pen,
    ))
}
type Credit<'a> = (u16, u16, u16, u16, &'a [u8]);
fn credits<'a>(f: &Face<'a>) -> Vec<Credit<'a>> {
    let mut v: Vec<_> = f
        .names()
        .into_iter()
        .filter(|n| matches!(n.name_id, 0 | 7 | 8 | 9 | 11..=14))
        .map(|n| {
            (
                n.name_id,
                n.platform_id as u16,
                n.encoding_id,
                n.language_id,
                n.name,
            )
        })
        .collect();
    v.sort();
    v
}
struct Source {
    data: Vec<u8>,
    hb: hb::Font,
    coverage: BTreeSet<u32>,
}
fn make(src: &Source, key: &str, w: &str, points: &[u32], q: usize, web: bool) -> Result<Vec<u8>> {
    let mut ttf = src.hb.subset(points, web)?;
    rename(&mut ttf, key, w)?;
    let data = woofwoof::compress(&ttf, "", q, true).context("compression")?;
    let bin = woofwoof::decompress(&data).context("readback")?;
    let a = Face::parse(&src.data, 0)?;
    let b = Face::parse(&bin, 0)?;
    ensure!(credits(&a) == credits(&b), "credits");
    ensure!(
        b.names()
            .into_iter()
            .any(|n| n.name_id == 1 && n.to_string() == Some(format!("Geulzip-{}", &key[..18]))),
        "family"
    );
    for &cp in points {
        let c = char::from_u32(cp).context("unicode")?;
        ensure!(glyph(&a, c)? == glyph(&b, c)?, "glyph U+{cp:X}");
    }
    Ok(data)
}
fn decode(raw: &[u8]) -> Result<Vec<u8>> {
    ensure!(
        raw.len() >= 48 && raw.starts_with(b"wOF2") && u32at(raw, 8) == raw.len(),
        "expected WOFF2 input"
    );
    ensure!(
        u32at(raw, 4) == 0x00010000,
        "expected single TrueType WOFF2 face"
    );
    ensure!(
        (12..=256 * 1024 * 1024).contains(&u32at(raw, 16)),
        "invalid expanded font size"
    );
    woofwoof::decompress(raw).context("WOFF2 decompression")
}

fn coverage(face: &Face) -> Result<BTreeSet<u32>> {
    let mut set = BTreeSet::new();
    for sub in face.tables().cmap.context("cmap")?.subtables {
        if sub.is_unicode() {
            sub.codepoints(|c| {
                if char::from_u32(c).is_some() && sub.glyph_index(c).is_some_and(|id| id.0 != 0) {
                    set.insert(c);
                }
            });
        }
    }
    ensure!(!set.is_empty(), "empty Unicode cmap");
    Ok(set)
}

fn versions(q: usize) -> Result<Value> {
    Ok(
        json!({"backend":"rust","worker":env!("CARGO_PKG_VERSION"),"target":env!("GEULZIP_TARGET"),
        "harfbuzz":hb::version()?,"harfbuzzLink":"static","quality":q.to_string()}),
    )
}

// Independent of the build directory, mtimes and ad-hoc platform signatures.
fn fingerprint(q: usize) -> Result<String> {
    let mut h = Sha256::new();
    for bytes in [
        include_bytes!("main.rs").as_slice(),
        include_bytes!("hb.rs"),
        include_bytes!("audit.rs"),
        include_bytes!("planner.rs"),
        include_bytes!("variable.rs"),
        include_bytes!("../Cargo.toml"),
        include_bytes!("../Cargo.lock"),
        include_bytes!("../build.rs"),
        env!("GEULZIP_HB_SOURCE").as_bytes(),
        &serde_json::to_vec(&versions(q)?)?,
    ] {
        h.update((bytes.len() as u64).to_be_bytes());
        h.update(bytes);
    }
    Ok(format!("{:x}", h.finalize()))
}

fn quality() -> Result<usize> {
    let q: usize = std::env::var("GEULZIP_QUALITY")
        .unwrap_or_else(|_| "11".into())
        .parse()
        .context("GEULZIP_QUALITY must be 0 to 11")?;
    ensure!(q <= 11, "GEULZIP_QUALITY must be 0 to 11");
    Ok(q)
}

fn read_cache(file: &Path, checksum: &Path) -> Option<Vec<u8>> {
    fs::read(file)
        .ok()
        .filter(|d| d.starts_with(b"wOF2") && fs::read_to_string(checksum).ok() == Some(sha(d)))
}

fn main() -> Result<()> {
    let q = quality()?;
    if std::env::args().nth(1).as_deref() == Some("--info") {
        return Ok(serde_json::to_writer(
            io::stdout(),
            &json!({"protocol":2,"engine":fingerprint(q)?,"versions":versions(q)?}),
        )?);
    }
    ensure!(
        std::env::args_os().len() == 1,
        "expected --info or a JSON request on stdin"
    );
    let req: Value = serde_json::from_reader(io::stdin())?;
    let engine = fingerprint(q)?;
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(req["jobs"].as_u64().unwrap_or(1).clamp(1, 8) as usize)
        .build()?;
    let inputs: Vec<_> = req["fonts"].as_object().context("fonts")?.iter().collect();
    let fonts: BTreeMap<String, Source> = pool.install(|| {
        inputs
            .into_par_iter()
            .map(|(w, f)| -> Result<_> {
                let weight = w.parse::<u16>()?;
                let raw = fs::read(string(&f["path"])?)?;
                ensure!(sha(&raw) == string(&f["sha256"])?, "source changed");
                let data = decode(&raw)?;
                let face = Face::parse(&data, 0)?;
                if f["axis"] == "wght" {
                    ensure!(
                        weight == 100 && req["fonts"].as_object().is_some_and(|m| m.len() == 1),
                        "expected one wght master"
                    );
                    variable::check(&face)?;
                } else {
                    ensure!(
                        f["axis"].is_null()
                            && face.tables().glyf.is_some()
                            && !face.is_variable()
                            && !face.is_italic()
                            && !face.is_oblique()
                            && face.weight().to_number() == weight,
                        "static TrueType weight {w}"
                    );
                }
                let coverage = coverage(&face)?;
                let hb = hb::Font::new(&data)?;
                Ok((w.clone(), Source { data, hb, coverage }))
            })
            .collect::<Result<_>>()
    })?;
    if req["mode"] == "hanCoverage" {
        let result = pool.install(|| variable::coverage_for_shards(&req, &fonts))?;
        serde_json::to_writer(io::stdout(), &result)?;
        return Ok(());
    }
    if req["mode"] == "audit" {
        let result = pool.install(|| audit::run(&req, &fonts, &engine))?;
        serde_json::to_writer(io::stdout(), &result)?;
        return Ok(());
    }
    ensure!(
        req["mode"] == "build",
        "expected a build, hanCoverage or audit request"
    );
    let result = pool.install(|| planner::build(&req, &fonts, &engine, q))?;
    serde_json::to_writer(io::stdout(), &result)?;
    Ok(())
}
