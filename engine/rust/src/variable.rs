//! One upright wght axis. A master is usable for an existing sharded
//! fallback only after the original shard has been checked for every glyph.
use super::*;
use ttf_parser::Tag;

const WGHT: Tag = Tag::from_bytes(b"wght");
pub const WEIGHTS: [u16; 9] = [100, 200, 300, 400, 500, 600, 700, 800, 900];

pub fn check(face: &Face) -> Result<()> {
    let axes = face.variation_axes();
    let axis = axes.into_iter().next().context("missing wght axis")?;
    ensure!(
        axes.len() == 1
            && axis.tag == WGHT
            && axis.min_value == 100.0
            && axis.def_value == 100.0
            && axis.max_value == 900.0
            && face.tables().glyf.is_some()
            && !face.is_italic()
            && !face.is_oblique(),
        "expected upright TrueType wght 100..900, default 100"
    );
    Ok(())
}

pub fn at(face: &mut Face, weight: u16) -> Result<()> {
    face.set_variation(WGHT, weight as f32)
        .context("set wght axis")
}

pub fn compare(before: &mut Face, after: &mut Face, set: &BTreeSet<u32>) -> Result<()> {
    check(before)?;
    check(after)?;
    for w in WEIGHTS {
        at(before, w)?;
        at(after, w)?;
        ensure!(
            before.units_per_em() == after.units_per_em()
                && before.ascender() == after.ascender()
                && before.descender() == after.descender()
                && before.line_gap() == after.line_gap(),
            "different variable font metrics at weight {w}"
        );
        for &u in set {
            let c = char::from_u32(u).context("non-scalar variable character")?;
            ensure!(
                glyph(before, c)? == glyph(after, c)?,
                "different glyph U+{u:X} at weight {w}"
            );
        }
    }
    at(before, 100)?;
    at(after, 100)
}

// CSS ranges can span holes in the cmap. A subset must not claim a
// character that the original shard would pass to the next family.
pub fn eligible(text: &str, shard: &Face, master: &BTreeSet<u32>) -> String {
    text.chars()
        .filter(|c| {
            master.contains(&u32::from(*c)) && shard.glyph_index(*c).is_some_and(|id| id.0 != 0)
        })
        .collect()
}

pub fn coverage_for_shards(req: &Value, fonts: &BTreeMap<String, Source>) -> Result<Value> {
    let master = fonts.get("100").context("missing variable master")?;
    check(&Face::parse(&master.data, 0)?)?;
    let shards = req["shards"].as_array().context("expected shards")?;
    let text = shards
        .par_iter()
        .map(|file| -> Result<String> {
            let raw = fs::read(string(&file["path"])?)?;
            ensure!(sha(&raw) == string(&file["sha256"])?, "shard changed");
            let data = decode(&raw)?;
            let shard = Face::parse(&data, 0)?;
            check(&shard)?;
            Ok(eligible(string(&file["text"])?, &shard, &master.coverage))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(json!(text.concat()))
}

pub fn sources(req: &Value, fonts: &BTreeMap<String, Source>) -> Result<Value> {
    let shards = req["shards"]
        .as_array()
        .context("expected variable font shards")?;
    let master = fonts.get("100").context("missing variable master")?;
    let mut covered = BTreeSet::new();
    let mut inputs = vec![];
    for file in shards {
        let set = string(&file["text"])?
            .chars()
            .map(u32::from)
            .collect::<BTreeSet<_>>();
        ensure!(
            !set.is_empty() && covered.is_disjoint(&set),
            "empty or overlapping variable shards"
        );
        covered.extend(&set);
        inputs.push((file, set));
    }
    let active = req["articles"]
        .as_array()
        .context("expected variable articles")?
        .iter()
        .map(|a| string(&a["requested"]["100"]))
        .collect::<Result<Vec<_>>>()?
        .into_iter()
        .flat_map(str::chars)
        .map(u32::from)
        .collect::<BTreeSet<_>>();
    ensure!(
        !active.is_empty() && covered == active,
        "source shard coverage mismatch"
    );
    inputs
        .par_iter()
        .try_for_each(|(input, set)| -> Result<()> {
            let raw = fs::read(string(&input["path"])?)?;
            ensure!(sha(&raw) == string(&input["sha256"])?, "shard changed");
            let data = decode(&raw)?;
            let mut original = Face::parse(&data, 0)?;
            let mut source = Face::parse(&master.data, 0)?;
            compare(&mut original, &mut source, set)
                .with_context(|| format!("shard {}", input["url"]))
        })?;
    Ok(
        json!({"weights":WEIGHTS,"shards":shards.len(),"glyphs":covered.len(),"comparisons":covered.len()*WEIGHTS.len()}),
    )
}
