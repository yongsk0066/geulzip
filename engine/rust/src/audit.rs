//! Decode published WOFF2s again. Compare by Unicode, outline and clusters:
//! a well-formed subset normally renumbers glyph IDs.
use super::*;
use unicode_normalization::UnicodeNormalization;

const SAMPLES: &[&str] = &[
    "한",
    "한글",
    "블로그",
    "글꼴",
    "폰트",
    "한국어",
    "가나다",
    "한",
    "한글",
    "ㄱㅏ",
    "한글 123",
    "2026년",
    "가 A",
    "오늘",
    "0123456789",
    "1.0",
    "[1]",
    "()",
    "fi",
    "ffi",
    "fl",
    "ffl",
    "office",
    "AV",
    "VA",
    "To",
    "Ta",
    "React",
    "CSS",
    "café",
    "e\u{301}",
    "日本語",
    "テスト",
    "です",
    "「」",
    "、。",
    "→",
    "…",
    "A가1",
    "글A",
    "한글と日本語",
    "Aあ9",
    "アA",
    "日本語 React",
    "「CSS」",
    "かな",
    "カナ",
    "ぁあァア",
    "か\u{3099}",
    "が",
    "ノード",
    "한字",
    "AI・한글",
    "e\u{301}A",
    "A.V.",
    "WA",
    "Yo",
    "fi→A",
];

fn is_hangul(cp: u32) -> bool {
    (0xac00..=0xd7a3).contains(&cp)
}
fn is_japanese(cp: u32) -> bool {
    matches!(cp,0x3041..=0x3096 | 0x30a1..=0x30fa | 0x3400..=0x9fff)
}
fn samples(points: &BTreeSet<u32>) -> BTreeSet<String> {
    let mut tests: BTreeSet<_> = SAMPLES
        .iter()
        .filter(|s| s.nfc().all(|c| points.contains(&u32::from(c))))
        .map(|s| s.to_string())
        .collect();
    // Also test a real combination from this exact weight, even in small subsets.
    let latin = points
        .iter()
        .copied()
        .filter_map(char::from_u32)
        .find(char::is_ascii_alphabetic);
    let ko = points
        .iter()
        .copied()
        .find(|p| is_hangul(*p))
        .and_then(char::from_u32);
    let ja = points
        .iter()
        .copied()
        .find(|p| is_japanese(*p))
        .and_then(char::from_u32);
    if let Some(c) = ko {
        tests.insert(c.to_string());
        tests.insert(c.to_string().nfd().collect());
    }
    if let Some(c) = ja {
        tests.insert(c.to_string());
    }
    let together: String = [latin, ko, ja].into_iter().flatten().collect();
    if !together.is_empty() {
        tests.insert(together);
    }
    if tests.is_empty()
        && let Some(c) = points
            .iter()
            .copied()
            .filter_map(char::from_u32)
            .find(|c| !c.is_control())
    {
        tests.insert(c.to_string());
    }
    tests
}

fn compare_shapes(
    src: (&Face, &hb::Shaper),
    dst: (&Face, &hb::Shaper),
    text: &str,
    locale: &str,
) -> Result<()> {
    let a = src.1.shape(text, locale)?;
    let b = dst.1.shape(text, locale)?;
    ensure!(a.len() == b.len(), "glyph count");
    for (left, right) in a.iter().zip(&b) {
        ensure!(
            left.cluster == right.cluster && left.position == right.position,
            "glyph positioning"
        );
        ensure!(
            by_id(src.0, ttf_parser::GlyphId(left.id))?
                == by_id(dst.0, ttf_parser::GlyphId(right.id))?,
            "shaped glyph changed"
        );
    }
    Ok(())
}

fn inspect(
    source: &Source,
    asset: &Value,
    weight: &str,
    locale: &str,
    requested: &BTreeSet<u32>,
) -> Result<(Value, Vec<u8>)> {
    let raw = fs::read(string(&asset["path"])?)?;
    let hash = sha(&raw);
    ensure!(
        hash == string(&asset["sha256"])?
            && raw.len() as u64 == asset["bytes"].as_u64().context("asset length")?,
        "font hash or size changed"
    );
    let bin = decode(&raw)?;
    let mut before = Face::parse(&source.data, 0)?;
    let mut after = Face::parse(&bin, 0)?;
    ensure!(
        before.units_per_em() == after.units_per_em()
            && before.ascender() == after.ascender()
            && before.descender() == after.descender()
            && before.line_gap() == after.line_gap()
            && before.weight() == after.weight()
            && after.tables().glyf.is_some()
            && after.is_variable() == before.is_variable(),
        "font metrics or type changed"
    );
    ensure!(
        credits(&before) == credits(&after),
        "copyright or license changed"
    );
    let mut named = false;
    for n in after.names() {
        if matches!(n.name_id, 1 | 3 | 4 | 6 | 16 | 18 | 21 | 25) {
            ensure!(
                n.to_string().is_some_and(|s| s.starts_with("Geulzip-"))
                    || n.name.starts_with(b"Geulzip-"),
                "unexpected family, name ID {}",
                n.name_id
            );
            named |= n.name_id == 1;
        }
    }
    ensure!(named, "missing font name");
    let mapped = coverage(&after)?;
    if before.is_variable() {
        variable::compare(&mut before, &mut after, &mapped)?;
    }
    if let Some(cp) = requested.difference(&mapped).next() {
        anyhow::bail!("missing glyph U+{cp:04X}");
    }
    ensure!(
        Some(requested.len() as u64) == asset["codepoints"].as_u64(),
        "different requested set size"
    );
    // HarfBuzz may preserve related mappings such as paired punctuation.
    for &cp in &mapped {
        let c = char::from_u32(cp).context("invalid code point")?;
        ensure!(
            glyph(&before, c)? == glyph(&after, c)?,
            "altered advance or outline U+{cp:04X}"
        );
        let source_name = before.glyph_index(c).and_then(|id| before.glyph_name(id));
        let saved_name = after.glyph_index(c).and_then(|id| after.glyph_name(id));
        ensure!(
            source_name == saved_name,
            "altered post glyph name U+{cp:04X}"
        );
    }
    let a = source.hb.shaper()?;
    let b = hb::Font::new(&bin)?.shaper()?;
    let cases = samples(&mapped);
    let (mut mixed, mut nfd) = (0, 0);
    for sample in &cases {
        compare_shapes((&before, &a), (&after, &b), sample, locale)
            .with_context(|| format!("shaping {sample:?}"))?;
        if sample.chars().any(|c| c.is_ascii_alphanumeric())
            && sample
                .chars()
                .any(|c| is_hangul(c.into()) || is_japanese(c.into()))
        {
            mixed += 1;
        }
        if !sample.nfc().eq(sample.chars()) {
            nfd += 1;
        }
    }
    Ok((
        json!({"sha256":hash,"weight":weight,"requested":requested.len(),"mappings":mapped.len(),
        "shapingCases":cases.len(),"decomposed":nfd,"mixed":mixed,"missing":0}),
        bin,
    ))
}

// Compare the final, separately encoded files against the unpartitioned
// source. Numeric and default shaping are checked independently. Keep each
// real text node intact, apart from characters handled by another family.
fn compare_runs(
    source: &Source,
    data: &[Vec<u8>],
    runs: &Value,
    wanted: &BTreeSet<u32>,
    first: &BTreeSet<u32>,
    locale: &str,
) -> Result<(usize, usize)> {
    let mut before = Face::parse(&source.data, 0)?;
    let mut original = source.hb.shaper()?;
    let mut dest = vec![];
    for bin in data {
        dest.push((Face::parse(bin, 0)?, hb::Font::new(bin)?.shaper()?));
    }
    let (mut tests, mut boundaries) = (0, 0);
    let instances: &[u16] = if before.is_variable() {
        &variable::WEIGHTS
    } else {
        &[0]
    };
    for &w in instances {
        if w != 0 {
            variable::at(&mut before, w)?;
            original.weight(w);
            for (face, shaper) in &mut dest {
                variable::at(face, w)?;
                shaper.weight(w);
            }
        }
        let mut checked = BTreeSet::new();
        for run in runs.as_array().into_iter().flatten() {
            planner::boundaries(string(run)?, wanted, first, |s, edges| {
                for tabular in [false, true] {
                    if tabular && !s.chars().any(|c| c.is_ascii_digit()) {
                        continue;
                    }
                    let (glyphs, script) = original.shape_run(s, locale, 0, tabular)?;
                    let mut i = 0;
                    for window in edges.windows(2) {
                        let (start, in_first) = window[0];
                        let idx = usize::from(!in_first);
                        let (face, font) =
                            dest.get(idx).context("missing part for a shaped run")?;
                        let fragment = &s[start..window[1].0];
                        for actual in font.shape_run(fragment, locale, script, tabular)?.0 {
                            let expected = glyphs.get(i).context("extra glyph after splitting")?;
                            ensure!(
                                expected.cluster == actual.cluster + u32::try_from(start)?
                                    && expected.position == actual.position,
                                "changed cluster or position at glyph {i}"
                            );
                            if checked.insert((expected.id, idx, actual.id)) {
                                ensure!(
                                    by_id(&before, ttf_parser::GlyphId(expected.id))?
                                        == by_id(face, ttf_parser::GlyphId(actual.id))?,
                                    "different shaped outlines at glyph {i}"
                                );
                            }
                            i += 1;
                        }
                    }
                    ensure!(i == glyphs.len(), "lost shaped glyphs");
                    tests += 1;
                    if edges.len() > 2 {
                        boundaries += 1;
                    }
                }
                Ok(())
            })
            .with_context(|| {
                format!(
                    "rendered run {:?}",
                    string(run)
                        .unwrap_or_default()
                        .chars()
                        .take(64)
                        .collect::<String>()
                )
            })?;
        }
    }
    Ok((tests, boundaries))
}

fn article(row: &Value, fonts: &BTreeMap<String, Source>) -> Result<Value> {
    let (mut run_cases, mut cross_part, mut requested_count, mut weight_count) = (0, 0, 0, 0);
    let locale = row["locale"].as_str().unwrap_or("und");
    let mut weights = vec![];
    let mut fallback = BTreeMap::new();
    let mut controls = BTreeMap::new();
    let assets = row["assets"].as_object().context("assets")?;
    for (weight, text) in row["requested"]
        .as_object()
        .context("requested characters")?
    {
        let font = fonts.get(weight).context("unknown weight")?;
        let mut wanted = BTreeSet::new();
        let mut other = String::new();
        let mut ignored = String::new();
        for c in string(text)?.chars() {
            if font.coverage.contains(&u32::from(c)) {
                wanted.insert(u32::from(c));
            } else if c.is_control()
                || matches!(u32::from(c),0x200b..=0x200d|0x2060|0xfe00..=0xfe0f|0xfeff)
            {
                ignored.push(c);
            } else {
                other.push(c);
            }
        }
        if !other.is_empty() {
            fallback.insert(weight, other);
        }
        if !ignored.is_empty() {
            controls.insert(weight, ignored);
        }
        if !wanted.is_empty() {
            let parts = assets
                .get(weight)
                .and_then(Value::as_array)
                .with_context(|| format!("missing weight {weight}"))?;
            ensure!((1..=2).contains(&parts.len()), "invalid partition count");
            let mut seen = BTreeSet::new();
            let mut first = BTreeSet::new();
            let mut files = vec![];
            for (idx, asset) in parts.iter().enumerate() {
                let text = string(&asset["text"])?;
                let assigned = text.chars().map(u32::from).collect::<BTreeSet<_>>();
                ensure!(
                    assigned.len() == text.chars().count()
                        && !assigned.is_empty()
                        && assigned.is_subset(&font.coverage),
                    "bad assigned scalars"
                );
                ensure!(
                    seen.is_disjoint(&assigned),
                    "overlapping ranges for {weight}"
                );
                ensure!(
                    string(&asset["unicodeRange"])? == ranges(&assigned),
                    "unicode-range mismatch"
                );
                if idx == 0 {
                    first = assigned.clone();
                }
                seen.extend(assigned.iter().copied());
                let (check, bin) = inspect(font, asset, weight, locale, &assigned)
                    .with_context(|| format!("weight {weight}"))?;
                files.push(bin);
                weights.push(check);
            }
            if let Some(cp) = wanted.difference(&seen).next() {
                anyhow::bail!("missing glyph U+{cp:04X}");
            }
            let (runs, cross) =
                compare_runs(font, &files, &row["runs"][weight], &wanted, &first, locale)
                    .with_context(|| format!("weight {weight}"))?;
            run_cases += runs;
            cross_part += cross;
            requested_count += wanted.len();
            weight_count += 1;
        }
    }
    ensure!(
        weight_count > 0 && weight_count == assets.len(),
        "missing or unexpected font asset"
    );
    Ok(
        json!({"url":row["url"],"locale":locale,"weights":weights,"outsideSource":fallback,"controls":controls,
         "runCases":run_cases,"crossPart":cross_part,"supported":requested_count}),
    )
}

pub fn run(req: &Value, fonts: &BTreeMap<String, Source>, engine: &str) -> Result<Value> {
    ensure!(
        string(&req["engine"])? == engine,
        "output was generated by a different Rust engine or quality setting"
    );
    let rows = req["articles"].as_array().context("articles")?;
    ensure!(!rows.is_empty(), "no articles");
    let results = rows
        .par_iter()
        .map(|row| article(row, fonts).with_context(|| format!("audit {}", row["url"])))
        .collect::<Result<Vec<_>>>()?;
    let mut result = json!({"engine":engine,"articles":results});
    if req["fonts"]["100"]["axis"] == "wght" {
        result["variable"] = variable::sources(req, fonts)?;
    }
    Ok(result)
}
