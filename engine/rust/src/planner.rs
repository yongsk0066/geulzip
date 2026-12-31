//! Compare actual encoded costs. The selected artifacts, never speculative
//! candidates, are published. A split has one reusable core and at most one tail.
use super::*;

type Points = BTreeSet<u32>;
type Counts = BTreeMap<u32, Frequency>;

#[derive(Default)]
struct Frequency {
    pages: usize,
    visible: usize,
    occurrences: usize,
    ui: usize,
}

#[derive(Default)]
struct Group {
    documents: usize,
    freq: Counts,
}

fn points(text: &str, font: &Source) -> Points {
    text.chars()
        .map(u32::from)
        .filter(|p| font.coverage.contains(p))
        .collect()
}
fn chars(set: &Points) -> String {
    set.iter().filter_map(|&cp| char::from_u32(cp)).collect()
}
fn strings(value: &Value) -> impl Iterator<Item = &str> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

impl Group {
    fn record(&mut self, requested: &Points, detail: &Value, weight: &str) {
        self.documents += 1;
        for cp in requested {
            self.freq.entry(*cp).or_default().pages += 1;
        }
        let mut seen = Points::new();
        for line in strings(&detail["runs"][weight]) {
            for cp in line.chars().map(u32::from) {
                if requested.contains(&cp) {
                    self.freq.entry(cp).or_default().occurrences += 1;
                    seen.insert(cp);
                }
            }
        }
        for cp in seen {
            self.freq.entry(cp).or_default().visible += 1;
        }
        if let Some(ui) = detail["chrome"][weight].as_str() {
            for cp in ui
                .chars()
                .map(u32::from)
                .collect::<Points>()
                .intersection(requested)
            {
                self.freq.entry(*cp).or_default().ui += 1;
            }
        }
    }
    fn shared(&self, mode: &str, threshold: usize, han: bool) -> Points {
        if self.documents < 3 || mode == "page" {
            return Points::new();
        }
        self.freq
            .iter()
            .filter_map(|(&cp, f)| {
                // Keep Latin words together. Frequent UI text is included even
                // on pages where it is only exposed after a viewport change.
                let ui = f.ui * 100 >= self.documents * 75;
                let include = ui
                    || (mode != "ui"
                        && (matches!(cp, 0x20..=0x24f|0x2000..=0x206f|0x2212)
                            || f.pages * 100 >= threshold * self.documents
                            || (!han
                                && !(0xac00..=0xd7a3).contains(&cp)
                                && f.pages * 10 >= self.documents)));
                include.then_some(cp)
            })
            .collect()
    }
    fn profile(&self, locale: &str, w: &str, core: &Points) -> Value {
        let frequencies: Vec<_> = self
            .freq
            .iter()
            .map(|(cp, f)| [*cp as usize, f.pages, f.visible, f.occurrences, f.ui])
            .collect();
        json!({"locale":locale,"weight":w,"documents":self.documents,"shared":chars(core),"frequencies":frequencies})
    }
}

/// Only split at shapes that are identical with and without the proposed
/// boundary. This catches kerning, contextual forms, accents and ligatures.
/// Font fallback creates a boundary of its own for unsupported code points.
pub(super) fn boundaries(
    text: &str,
    wanted: &Points,
    core: &Points,
    mut visit: impl FnMut(&str, &[(usize, bool)]) -> Result<()>,
) -> Result<()> {
    for s in text
        .split(|c: char| !wanted.contains(&u32::from(c)))
        .filter(|s| !s.is_empty())
    {
        let mut edges = vec![];
        for (ix, c) in s.char_indices() {
            let shared = core.contains(&u32::from(c));
            if edges.last().is_none_or(|&(_, was)| shared != was) {
                edges.push((ix, shared));
            }
        }
        edges.push((s.len(), false));
        visit(s, &edges)?;
    }
    Ok(())
}

// Find the nearest code point assigned to the other fragment whenever
// HarfBuzz changes the run at a split. A punctuation glyph can depend on
// the neighboring syllable, even when its advance happens to be identical.
fn boundary_conflicts(
    source: &Source,
    detail: &Value,
    w: &str,
    wanted: &Points,
    core: &Points,
) -> Result<Points> {
    let mut conflicts = Points::new();
    let locale = detail["locale"].as_str().unwrap_or("und");
    let font = source.hb.shaper()?;
    for line in strings(&detail["runs"][w]) {
        boundaries(line, wanted, core, |s, edges| {
            if edges.len() <= 2 {
                return Ok(());
            }
            let (original, script) = font.shape_run(s, locale, 0, false)?;
            let mut combined = vec![];
            for edge in edges.windows(2) {
                let start = edge[0].0;
                let run = &s[start..edge[1].0];
                if start != 0
                    && run
                        .chars()
                        .next()
                        .is_some_and(unicode_normalization::char::is_combining_mark)
                {
                    conflicts.extend(s.chars().map(u32::from).filter(|cp| !core.contains(cp)));
                    return Ok(());
                }
                for mut glyph in font.shape_run(run, locale, script, false)?.0 {
                    glyph.cluster += u32::try_from(start)?;
                    combined.push(glyph);
                }
            }
            if original != combined {
                let mut found = false;
                for (a, b) in original.iter().zip(&combined).filter(|(a, b)| a != b) {
                    let i = a.cluster.min(b.cluster) as usize;
                    if !s.is_char_boundary(i) {
                        continue;
                    }
                    let next = s[i..].chars().take(5).enumerate();
                    let previous = s[..i]
                        .chars()
                        .rev()
                        .take(4)
                        .enumerate()
                        .map(|(j, c)| (j + 1, c));
                    if let Some((_, c)) = next
                        .chain(previous)
                        .filter(|(_, c)| !core.contains(&u32::from(*c)))
                        .min_by_key(|(j, _)| *j)
                    {
                        conflicts.insert(u32::from(c));
                        found = true;
                    }
                }
                if !found || original.len() != combined.len() {
                    conflicts.extend(s.chars().map(u32::from).filter(|cp| !core.contains(cp)));
                }
            }
            Ok(())
        })?;
    }
    Ok(conflicts)
}

struct Candidate<'a> {
    weight: &'a str,
    points: Points,
    encoded: Vec<u32>,
    family: String,
}
struct Choice {
    exact: String,
    split: Vec<String>,
    prevented: bool,
}

struct Encoded {
    data: Vec<u8>,
    digest: String,
    hit: bool,
}

struct Mode<'a> {
    strategy: &'a str,
    threshold: usize,
    max_ratio: f64,
    selected: BTreeSet<String>,
    web: bool,
}
impl<'a> Mode<'a> {
    fn parse(req: &'a Value) -> Result<Self> {
        let policy = &req["strategy"];
        let strategy = policy["mode"].as_str().unwrap_or("page");
        ensure!(
            matches!(strategy, "page" | "ui" | "site" | "locale"),
            "unknown strategy"
        );
        let threshold = policy["minPercent"].as_u64().unwrap_or(35) as usize;
        let max_ratio = policy["maxRatio"].as_f64().unwrap_or(2.0);
        ensure!(
            (1..=100).contains(&threshold) && (1.0..=4.0).contains(&max_ratio),
            "invalid cost bounds"
        );
        let selected = policy["weights"]
            .as_array()
            .map(|a| a.iter().map(Value::to_string).collect())
            .unwrap_or_else(|| BTreeSet::from(["400".into(), "500".into(), "600".into()]));
        let web = match req["features"].as_str().unwrap_or("all") {
            "all" => false,
            "text" => true,
            _ => anyhow::bail!("unknown OpenType feature policy"),
        };
        Ok(Self {
            strategy,
            threshold,
            max_ratio,
            selected,
            web,
        })
    }
    fn group<'b>(&self, d: &'b Value) -> &'b str {
        if self.strategy == "site" || self.strategy == "ui" {
            "*"
        } else {
            d["locale"].as_str().unwrap_or("und")
        }
    }
}

pub fn build(
    req: &Value,
    fonts: &BTreeMap<String, Source>,
    engine: &str,
    q: usize,
) -> Result<Value> {
    let policy = Mode::parse(req)?;
    let cache = Path::new(string(&req["cache"])?);
    let out = Path::new(string(&req["output"])?);
    fs::create_dir_all(cache)?;
    fs::create_dir_all(out)?;
    let pages = req["pages"].as_array().context("pages")?;
    let details = req["details"].as_array().context("page details")?;
    ensure!(
        details.len() == pages.len() && !pages.is_empty(),
        "missing page profiles"
    );
    let mut groups: BTreeMap<(&str, &str), Group> = BTreeMap::new();
    let mut sets = vec![];
    for (page, detail) in pages.iter().zip(details) {
        let mut row = BTreeMap::new();
        for (weight, text) in page.as_object().context("weights")? {
            let font = fonts.get(weight).context("unknown weight")?;
            let wanted = points(string(text)?, font);
            if wanted.is_empty() {
                continue;
            }
            let w = weight.as_str();
            groups
                .entry((policy.group(detail), w))
                .or_default()
                .record(&wanted, detail, w);
            row.insert(w, wanted);
        }
        sets.push(row);
    }
    let mut profiles = vec![];
    let mut cores = BTreeMap::new();
    for (&(locale, w), g) in &groups {
        let core = if policy.selected.contains(w) {
            g.shared(
                policy.strategy,
                policy.threshold,
                req["fonts"][w]["axis"] == "wght",
            )
        } else {
            Points::new()
        };

        cores.insert((locale, w), core);
    }
    // Resolve context dependencies for the entire corpus before naming files.
    // Shared sets grow monotonically and are independent of URL visitation order.
    let initial = cores.clone();
    for _ in 0..3 {
        if !matches!(policy.strategy, "locale" | "site") {
            break;
        }
        let mut promote: BTreeMap<(&str, &str), Points> = BTreeMap::new();
        for (row, d) in sets.iter().zip(details) {
            for (&w, wanted) in row {
                let key = (policy.group(d), w);
                let core = &cores[&key];
                if core.is_disjoint(wanted) || wanted.is_subset(core) {
                    continue;
                }
                let conflicts = boundary_conflicts(&fonts[w], d, w, wanted, core)?;
                if !conflicts.is_empty() && conflicts.len() <= 12 {
                    promote.entry(key).or_default().extend(conflicts);
                }
            }
        }
        if promote.is_empty() {
            break;
        }
        for (k, v) in promote {
            let limit = (initial[&k].len() / 3).max(12);
            if v.len() + cores[&k].len() <= initial[&k].len() + limit {
                cores.get_mut(&k).unwrap().extend(v);
            }
        }
    }
    for (&(locale, w), core) in &cores {
        let k = (locale, w);
        let mut p = groups[&k].profile(locale, w, core);
        p["promoted"] = json!(chars(&core.difference(&initial[&k]).copied().collect()));
        profiles.push(p);
    }
    let mut tasks: BTreeMap<String, Candidate> = BTreeMap::new();
    let mut choices = vec![];
    for (sets, d) in sets.iter().zip(details) {
        let mut row = BTreeMap::new();
        for (&w, wanted) in sets {
            let mut add = |set: &Points, residual: bool| -> Result<String> {
                // CoreText measures the cap and round glyphs even when a
                // secondary face only draws Hangul. These probes stay out
                // of its CSS range and do not own any additional text.
                let mut encoded = set.clone();
                if residual {
                    encoded.extend(
                        "Xo".chars()
                            .map(u32::from)
                            .filter(|c| fonts[w].coverage.contains(c)),
                    );
                }
                let identity =
                    serde_json::to_vec(&(&req["fonts"][w]["sha256"], w, policy.web, &encoded))?;
                let family = sha(&identity);
                let key =
                    sha(format!("{engine}-{family}-{}", sha(&serde_json::to_vec(set)?)).as_bytes());
                tasks.entry(key.clone()).or_insert_with(|| Candidate {
                    weight: w,
                    points: set.clone(),
                    encoded: encoded.into_iter().collect(),
                    family,
                });
                Ok(key)
            };
            let exact = add(wanted, false)?;
            let core = &cores[&(policy.group(d), w)];
            let mut split = vec![];
            let mut prevented = false;
            if !core.is_disjoint(wanted) && core != wanted {
                if boundary_conflicts(&fonts[w], d, w, wanted, core)?.is_empty() {
                    split.push(add(core, false)?);
                    let tail = wanted.difference(core).copied().collect::<Points>();
                    if !tail.is_empty() {
                        split.push(add(&tail, true)?)
                    }
                } else {
                    prevented = true;
                }
            }
            row.insert(
                w,
                Choice {
                    exact,
                    split,
                    prevented,
                },
            );
        }
        choices.push(row);
    }
    let encoded: BTreeMap<_, _> = tasks
        .par_iter()
        .map(|(key, t)| -> Result<_> {
            let file = cache.join(format!("{key}.woff2"));
            let checksum = cache.join(format!("{key}.sha256"));
            let cached = read_cache(&file, &checksum);
            let hit = cached.is_some();
            let data = match cached {
                Some(d) => d,
                None => make(
                    &fonts[t.weight],
                    &t.family,
                    t.weight,
                    &t.encoded,
                    q,
                    policy.web,
                )?,
            };
            let digest = sha(&data);
            if !hit {
                atomic(&file, &data)?;
                atomic(&checksum, digest.as_bytes())?;
            }
            Ok((key.clone(), Encoded { data, digest, hit }))
        })
        .collect::<Result<_>>()?;
    let mut selected = BTreeSet::new();
    let mut costs = vec![];
    let mut css = vec![];
    let mut results = vec![];
    for row in choices {
        let mut costs_by_weight = BTreeMap::new();
        let mut fallback = BTreeMap::new();
        let mut result = BTreeMap::new();
        for (w, c) in row {
            let own = encoded[&c.exact].data.len();
            let split = c
                .split
                .iter()
                .map(|key| encoded[key].data.len())
                .collect::<Vec<_>>();
            let first = split.iter().sum::<usize>();
            let repeat = split.get(1).copied().unwrap_or(0);
            // The request charge avoids splitting off tiny reusable fragments.
            let use_shared = !split.is_empty()
                && first as f64 <= own as f64 * policy.max_ratio
                && repeat + 1500 < own;
            costs_by_weight.insert(w,json!({"exact":own,"candidate":split,"shared":use_shared,"unsafeBoundary":c.prevented}));
            let keys = if use_shared { c.split } else { vec![c.exact] };
            let mut assets = vec![];
            let mut assigned = Points::new();
            for (i, key) in keys.into_iter().enumerate() {
                let item = &encoded[&key];
                let points = &tasks[&key].points;
                assigned.extend(points.iter().copied());
                if selected.insert(key) {
                    atomic(&out.join(format!("{}.woff2", item.digest)), &item.data)?;
                }
                let role = if use_shared && i == 0 {
                    "shared"
                } else {
                    "page"
                };
                assets.push(
                    json!({"sha256":item.digest,"bytes":item.data.len(),"codepoints":points.len(),
                    "text":chars(points),"unicodeRange":ranges(points),"role":role}),
                );
            }
            fallback.insert(
                w,
                ranges(&fonts[w].coverage.difference(&assigned).copied().collect()),
            );
            result.insert(w, assets);
        }
        costs.push(costs_by_weight);
        css.push(fallback);
        results.push(result);
    }
    let hits = selected.iter().filter(|key| encoded[*key].hit).count();
    Ok(
        json!({"engine":engine,"versions":versions(q)?,"ranges":css,"hits":hits,"generated":selected.len()-hits,
        "pages":results,"planning":{"strategy":policy.strategy,"features":if policy.web{"text"}else{"all"},
        "minPercent":policy.threshold,"maxRatio":policy.max_ratio,"candidateCount":encoded.len(),
        "frequencyColumns":["codepoint","requestedPages","renderedPages","occurrences","uiPages"],
        "profiles":profiles,"costs":costs}}),
    )
}
