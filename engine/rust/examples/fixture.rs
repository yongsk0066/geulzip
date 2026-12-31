// A synthetic TrueType font for native, package and browser tests. No installed
// fonts or external tools. Every glyph is either a triangle or a space.
use std::collections::{BTreeMap, BTreeSet};

fn words(nums: &[u16]) -> Vec<u8> {
    nums.iter().flat_map(|n| n.to_be_bytes()).collect()
}
fn put(b: &mut [u8], offset: usize, n: u16) {
    b[offset..offset + 2].copy_from_slice(&n.to_be_bytes());
}
fn pad(b: &mut Vec<u8>) {
    b.resize(b.len().next_multiple_of(4), 0);
}
fn checksum(b: &[u8]) -> u32 {
    b.as_chunks::<4>()
        .0
        .iter()
        .map(|c| u32::from_be_bytes(*c))
        .fold(0, u32::wrapping_add)
}
fn search(n: u16, stride: u16) -> [u16; 3] {
    let power = n.ilog2() as u16;
    let range = (1 << power) * stride;
    [range, power, n * stride - range]
}
fn cmap(chars: &BTreeSet<u16>) -> Vec<u8> {
    let mut runs: Vec<(u16, u16, u16)> = Vec::new();
    for (i, &cp) in chars.iter().enumerate() {
        if let Some((_, end, _)) = runs.last_mut()
            && cp == *end + 1
        {
            *end = cp;
        } else {
            runs.push((cp, cp, (i as u16 + 1).wrapping_sub(cp)));
        }
    }
    runs.push((65535, 65535, 1));
    let n = runs.len() as u16;
    let mut table = words(&[0, 1, 3, 1, 0, 12, 4, 16 + 8 * n, 0, n * 2]);
    table.extend(words(&search(n, 2)));
    for &(_, end, _) in &runs {
        table.extend(end.to_be_bytes())
    }
    table.extend([0, 0]);
    for &(start, _, _) in &runs {
        table.extend(start.to_be_bytes())
    }
    for &(_, _, delta) in &runs {
        table.extend(delta.to_be_bytes())
    }
    table.resize(table.len() + 2 * runs.len(), 0);
    table
}
fn names() -> Vec<u8> {
    let records = [
        (0, "Synthetic test outlines"),
        (1, "Fixture"),
        (2, "Regular"),
        (4, "Fixture Regular"),
        (6, "Fixture-Regular"),
        (13, "For testing"),
        (14, "https://example.org/fixture"),
        (256, "Unreferenced stylistic set label"),
    ];
    let n = records.len() as u16;
    let mut table = words(&[0, n, 6 + 12 * n]);
    let mut data = Vec::new();
    for (id, s) in records {
        table.extend(words(&[
            3,
            1,
            0x409,
            id,
            s.len() as u16 * 2,
            data.len() as u16,
        ]));
        data.extend(s.encode_utf16().flat_map(u16::to_be_bytes));
    }
    table.extend(data);
    table
}
// DFLT → liga → type 4 (f i) → unencoded ligature. Its shape and advance
// differ from either component, so loss of GSUB is observable.
fn substitution(f: u16, i: u16, lig: u16) -> Vec<u8> {
    let mut b = words(&[1, 0, 10, 30, 44, 1]);
    b.extend(b"DFLT");
    b.extend(words(&[8, 4, 0, 0, 65535, 1, 0, 1]));
    b.extend(b"liga");
    b.extend(words(&[
        8, 0, 1, 0, 1, 4, 4, 0, 1, 8, 1, 18, 1, 8, 1, 4, lig, 2, i, 1, 1, f,
    ]));
    b
}
pub fn font(weight: u16) -> Vec<u8> {
    let chars: BTreeSet<u16> = (32..=126)
        .chain(0xac00..0xb800)
        .chain("한글폰트안녕하세요홈힣…·•日本語カナです、。é가족한국어모서울세계".encode_utf16())
        .collect();
    let glyph = |c: char| 1 + chars.iter().position(|&x| x == c as u16).unwrap() as u16;
    let count = chars.len() as u16 + 2;
    let mut glyf = vec![];
    let mut loca = vec![];
    let mut hmtx = vec![];
    for n in 0..count {
        loca.extend((glyf.len() as u32).to_be_bytes());
        hmtx.extend(words(&[580 + n % 70, 50]));
        if n == 1 {
            continue;
        }
        let height = 550 + n.wrapping_mul(71) % 150;
        let dx = 20 + n.wrapping_mul(43) % 440;
        glyf.extend(words(&[1, 50, 0, 530, height, 2, 0]));
        glyf.extend([1, 1, 1]);
        glyf.extend(words(&[
            50,
            dx,
            480 - dx,
            0,
            height,
            0u16.wrapping_sub(height),
        ]));
        pad(&mut glyf);
    }
    loca.extend((glyf.len() as u32).to_be_bytes());
    let mut head = vec![0; 54];
    put(&mut head, 0, 1);
    put(&mut head, 4, 1);
    head[12..16].copy_from_slice(&0x5f0f3cf5_u32.to_be_bytes());
    put(&mut head, 18, 1000);
    head[36..44].copy_from_slice(&words(&[50, 0, 530, 699]));
    put(&mut head, 46, 8);
    put(&mut head, 48, 2);
    put(&mut head, 50, 1);
    let mut hhea = words(&[1, 0, 820, (-180i16) as u16, 0, 649, 50, 50, 530, 1]);
    hhea.resize(36, 0);
    put(&mut hhea, 34, count);
    let mut os2 = words(&[0, 600, weight, 5]);
    os2.resize(78, 0);
    os2[58..62].copy_from_slice(b"TEST");
    os2[62..78].copy_from_slice(&words(&[
        64,
        32,
        *chars.last().unwrap(),
        820,
        (-180i16) as u16,
        0,
        820,
        180,
    ]));
    let mut post = vec![0; 32];
    put(&mut post, 0, 3);
    let tables = BTreeMap::from([
        (b"head", head),
        (b"hhea", hhea),
        (
            b"maxp",
            words(&[1, 0, count, 3, 1, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0]),
        ),
        (b"OS/2", os2),
        (b"hmtx", hmtx),
        (b"cmap", cmap(&chars)),
        (b"loca", loca),
        (b"glyf", glyf),
        (b"name", names()),
        (b"post", post),
        (b"GSUB", substitution(glyph('f'), glyph('i'), count - 1)),
    ]);
    let n = tables.len() as u16;
    let mut sfnt = words(&[1, 0, n]);
    sfnt.extend(words(&search(n, 16)));
    sfnt.resize(12 + 16 * tables.len(), 0);
    let mut adjust = 0;
    for (j, (tag, mut data)) in tables.into_iter().enumerate() {
        let len = data.len() as u32;
        pad(&mut data);
        let at = 12 + 16 * j;
        let off = sfnt.len() as u32;
        if tag == b"head" {
            adjust = sfnt.len() + 8;
        }
        sfnt[at..at + 4].copy_from_slice(tag);
        for (k, v) in [checksum(&data), off, len].into_iter().enumerate() {
            sfnt[at + 4 + 4 * k..at + 8 + 4 * k].copy_from_slice(&v.to_be_bytes());
        }
        sfnt.extend(data);
    }
    let check = 0xb1b0afba_u32.wrapping_sub(checksum(&sfnt));
    sfnt[adjust..adjust + 4].copy_from_slice(&check.to_be_bytes());
    woofwoof::compress(&sfnt, "", 8, true).unwrap()
}

#[cfg(not(test))]
fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let file = args.next().expect("path");
    let weight = args.next().expect("weight").parse()?;
    std::fs::write(file, font(weight))?;
    Ok(())
}
