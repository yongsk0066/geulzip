use super::*;
mod fixture {
    include!("../examples/fixture.rs");
}

fn source(raw: &[u8]) -> Result<Source> {
    let data = decode(raw)?;
    let coverage = coverage(&Face::parse(&data, 0)?)?;
    let hb = hb::Font::new(&data)?;
    Ok(Source { data, hb, coverage })
}

#[test]
fn ranges_merge_consecutive_scalars_and_skip_invisible_joiners() {
    let set = BTreeSet::from([
        0xac00, 65, 66, 68, 0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0x1f60a,
    ]);
    assert_eq!(ranges(&set), "U+41-42,U+44,U+AC00,U+1F60A");
}

#[test]
fn malformed_woff2_or_collection_is_rejected() {
    assert!(decode(b"wOF2").is_err());
    let mut data = fixture::font(400);
    assert!(decode(&data[..data.len() - 1]).is_err());
    data[4..8].copy_from_slice(b"ttcf");
    assert!(decode(&data).is_err());
}

#[test]
fn han_coverage_uses_both_cmaps_even_when_css_declares_a_larger_range() -> Result<()> {
    let original = source(&fixture::font(400))?;
    let key = sha(b"fallback");
    let subset = make(&original, &key, "400", &[u32::from('日')], 6, false)?;
    let data = decode(&subset)?;
    let face = Face::parse(&data, 0)?;
    assert!(original.coverage.contains(&u32::from('本')));
    assert_eq!(variable::eligible("日本", &face, &original.coverage), "日");
    assert_eq!(
        variable::eligible("日本", &face, &BTreeSet::from([u32::from('本')])),
        ""
    );
    Ok(())
}

#[test]
fn multilingual_subset_is_repeatable_and_keeps_credits_outlines_and_ligatures() -> Result<()> {
    let s = source(&fixture::font(400))?;
    let text = "office 한글 ABC 日本語ですカナé";
    let points: Vec<_> = text
        .chars()
        .map(u32::from)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let key = sha(text.as_bytes());
    let raw = make(&s, &key, "400", &points, 11, false)?;
    assert_eq!(raw, make(&s, &key, "400", &points, 11, false)?);
    let after = source(&raw)?;
    assert!(!after.coverage.contains(&u32::from('홈')));
    let before = Face::parse(&s.data, 0)?;
    let face = Face::parse(&after.data, 0)?;
    assert!(!credits(&before).is_empty());
    assert_eq!(credits(&before), credits(&face));
    assert!(face.names().into_iter().any(
        |name| name.name_id == 1 && name.to_string().is_some_and(|s| s.starts_with("Geulzip-"))
    ));
    for c in text.chars() {
        assert!(glyph(&before, c)? == glyph(&face, c)?)
    }
    let shape = after.hb.shaper()?;
    assert_eq!(s.hb.shaper()?.shape("fi", "en")?.len(), 1);
    assert_eq!(shape.shape("fi", "en")?.len(), 1);
    assert_eq!(
        shape.shape("한", "ko")?[0].id,
        shape.shape("한", "ko")?[0].id
    );
    Ok(())
}

#[test]
fn cache_corruption_is_never_a_hit() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let file = dir.path().join("font.woff2");
    let checksum = dir.path().join("font.sha256");
    let data = fixture::font(400);
    atomic(&file, &data)?;
    assert!(read_cache(&file, &checksum).is_none());
    atomic(&checksum, sha(&data).as_bytes())?;
    assert_eq!(read_cache(&file, &checksum), Some(data));
    atomic(&file, b"wOF2truncated")?;
    assert!(read_cache(&file, &checksum).is_none());
    Ok(())
}

#[test]
fn ui_split_keeps_a_ligature_together_and_rejects_bad_policies() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let raw = fixture::font(400);
    let fonts = BTreeMap::from([("400".to_owned(), source(&raw)?)]);
    let mut request = json!({
        "cache":dir.path().join("cache"), "output":dir.path().join("out"),
        "fonts":{"400":{"sha256":sha(&raw)}},
        "pages":vec![json!({"400":"fi한글"});3],
        "details":vec![json!({"locale":"ko","chrome":{"400":"f"},"runs":{"400":["fi한글"]}});3],
        "strategy":{"mode":"ui","maxRatio":4}, "features":"text"
    });
    let result = planner::build(&request, &fonts, "test", 11)?;
    let profile = &result["planning"]["profiles"][0];
    // UI only permits characters found in the site chrome. Keep this page
    // intact rather than breaking the "fi" cluster into two fonts.
    assert_eq!(profile["shared"], "f");
    assert_eq!(
        result["planning"]["costs"][0]["400"]["unsafeBoundary"],
        true
    );
    assert_eq!(profile["documents"], 3);
    assert_eq!(profile["frequencies"][0], json!([102, 3, 3, 3, 3]));
    // A safe boundary can still be too expensive to justify a request.
    request["details"] = json!(vec![
        json!({"locale":"ko","chrome":{"400":"fi"},"runs":{"400":["fi한글"]}});
        3
    ]);
    let result = planner::build(&request, &fonts, "test", 11)?;
    assert_eq!(
        result["planning"]["costs"][0]["400"]["unsafeBoundary"],
        false
    );
    assert_eq!(
        result["planning"]["costs"][0]["400"]["candidate"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(result["planning"]["costs"][0]["400"]["shared"], false);
    assert_eq!(result["pages"][0]["400"][0]["role"], "page");
    for invalid in [
        json!({"mode":"invalid"}),
        json!({"minPercent":0}),
        json!({"maxRatio":4.1}),
    ] {
        request["strategy"] = invalid;
        assert!(planner::build(&request, &fonts, "test", 11).is_err());
    }
    Ok(())
}

#[test]
fn text_policy_discards_orphan_labels_without_touching_notices_or_shaping() -> Result<()> {
    let original = source(&fixture::font(400))?;
    let before = Face::parse(&original.data, 0)?;
    let sample = "fi한";
    let points = sample.chars().map(u32::from).collect::<Vec<_>>();
    let key = sha(sample.as_bytes());
    for web in [false, true] {
        let raw = make(&original, &key, "400", &points, 11, web)?;
        let reduced = source(&raw)?;
        let after = Face::parse(&reduced.data, 0)?;
        assert_eq!(credits(&before), credits(&after));
        assert_eq!(after.names().into_iter().any(|n| n.name_id == 256), !web);
        assert_eq!(
            reduced
                .hb
                .shaper()?
                .shape_run("fi", "en", 0, false)?
                .0
                .len(),
            1
        );
    }
    Ok(())
}

#[test]
fn variable_fallback_does_not_accept_a_static_font_or_an_empty_mapping() -> Result<()> {
    let s = source(&fixture::font(400))?;
    let f = Face::parse(&s.data, 0)?;
    assert!(variable::check(&f).is_err());
    let fonts = BTreeMap::from([("100".to_owned(), s)]);
    let mut request = json!({"articles":[{"requested":{"100":"日"}}],"shards":[]});
    assert!(variable::sources(&request, &fonts).is_err());
    request["shards"] = json!([{"text":"日"},{"text":"日"}]);
    assert!(variable::sources(&request, &fonts).is_err());
    Ok(())
}
