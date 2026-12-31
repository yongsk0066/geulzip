import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { writeFixture } from "./fixtures.mjs";
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink, readdir } from "node:fs/promises";
import { chromium } from "playwright";
import { audit, build, verify } from "../dist/index.js";
import { planPage } from "../dist/astro.js";
import { assetRoot, normalize, resolveAsset, resolveArticle } from "../dist/paths.js";
import { serve } from "../dist/server.js";
import { openPage, ready, rejectedFonts, settled, trackFonts } from "../dist/browser.js";

const property = "--body-font";
const url = "/_astro/fixture.woff2";
const markup = (word) =>
  '<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>' +
  '@font-face{font-family:"Fixture Embedded";src:url(' +
  url +
  ') format("woff2");font-style:normal;font-weight:400;font-display:swap}' +
  '@font-face{font-family:"Fixture Embedded fallback";src:local("Arial")}' +
  ':root{--body-font:"Fixture Embedded","Fixture Embedded fallback",sans-serif}' +
  'body {font-family:var(--body-font)} p::after{content:"+"}' +
  '</style><link crossorigin as="font" href="' +
  url +
  '" rel="preload"><title>Untouched</title></head>' +
  '<body><article><p data-label="폰트">' +
  word +
  '</p><span>한</span><img alt="안녕"></article></body></html>';
function config(root) {
  return {
    input: path.join(root, "dist"),
    output: path.join(root, "result"),
    cache: path.join(root, "cache"),
    license: path.join(root, "license.txt"),
    variable: property,
    widths: [390, 1100],
    jobs: 2,
    articles: [{ url: "/글/" }, { url: "/two/" }],
    rules: [{ selector: "[data-label]", weights: [400], value: { attribute: "data-label" } }],
  };
}
async function prepare(t) {
  const root = await mkdtemp(path.join(tmpdir(), "gz-tests-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const c = config(root);
  await mkdir(c.input);
  return c;
}
async function page(c, route, word) {
  const dst = resolveArticle(c.input, route);
  await mkdir(path.dirname(dst), { recursive: true });
  await writeFile(dst, markup(word));
}

test("changes only the target family, preserves its fallback and replaces the preload", () => {
  const doc = markup("한글");
  const plan = planPage(doc, property);
  assert.deepEqual(plan.preload, ["400"]);
  assert.equal(plan.family, "Fixture Embedded");
  assert.deepEqual(plan.urls, { 400: url });
  const output = plan.render(
    { 400: [{ url: "/s.woff2", unicodeRange: "U+20-7E" }] },
    "Subset",
    { 400: "U+AC00-D7A3" },
    "/license.txt",
  );
  assert.ok(output.includes('src:url("/s.woff2") format("woff2"),url(' + url + ")"));
  assert.ok(output.includes('href="/s.woff2" rel="preload"'));
  assert.ok(output.includes('font-family:"Fixture Embedded fallback";src:local("Arial")'));
  assert.ok(output.includes('--body-font:"Subset","Fixture Embedded fallback",sans-serif'));
  assert.equal(output.split("</head>")[1], doc.split("</head>")[1]);
  assert.ok(output.includes("unicode-range:U+AC00-D7A3"));
  assert.ok(output.includes('font-family:"Subset"'));
  assert.ok(output.indexOf("U+AC00-D7A3") < output.indexOf("/s.woff2"));
  assert.ok(output.includes("/license.txt"));
});

test("a missing system fallback is optional, a broken web font still fails", async () => {
  const browser = await chromium.launch();
  try {
    const page = await openPage(browser, 390);
    await page.setContent(
      '<style>@font-face{font-family:Optional;src:local("Geulzip Absent Font 4728")}' +
        "body{font-family:Optional,sans-serif}</style>text",
    );
    await settled(page);
    assert.equal(await page.evaluate(() => [...document.fonts][0].status), "error");
    assert.deepEqual(await rejectedFonts(page), []);
    await page.addStyleTag({
      content:
        '@font-face{font-family:Broken;src:local("Geulzip Absent Font 4728"),url(data:font/woff2;base64,AAAA)}body{font-family:Broken,sans-serif}',
    });
    await settled(page);
    assert.deepEqual(await rejectedFonts(page), ["Broken"]);
  } finally {
    await browser.close();
  }
});

test("verifies unsized lazy images even below the loading threshold", async (t) => {
  const c = await prepare(t);
  c.articles = [{ url: "/one/" }];
  c.widths = [390];
  await mkdir(path.join(c.input, "_astro"));
  await writeFile(c.license, "Test fixture license");
  writeFixture(resolveAsset(c.input, url));
  await writeFile(
    path.join(c.input, "image.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="123"/>',
  );
  await page(
    c,
    "/one/",
    '한글 office<span style="display:block;height:12000px"></span><img style="display:block" src="/image.svg" loading="lazy">',
  );
  await build(c);
  const { ref, target } = (await verify(c)).results[0].frames[0];
  assert.ok(ref.frame.bodyHeight >= 12123);
  assert.equal(target.frame.bodyHeight, ref.frame.bodyHeight);
});

test("keeps the primary face last for ink skipping on links with an unused tail", () => {
  const plan = planPage(markup("Explainer: improved"), property);
  const html = plan.render(
    {
      400: [
        { url: "/core.woff2", unicodeRange: "U+20-7E" },
        { url: "/tail.woff2", unicodeRange: "U+30E4" },
      ],
    },
    "Subset",
    { 400: "U+AC00-D7A3" },
    "/license.txt",
  );
  const faces = html.match(/@font-face\{font-family:"Subset"[^}]+\}/g);
  assert.equal(faces.length, 3);
  assert.match(faces[0], /unicode-range:U\+AC00-D7A3/);
  assert.ok(faces[1].includes("/tail.woff2") && faces[1].includes("unicode-range:U+30E4"));
  assert.ok(faces[2].includes("/core.woff2") && !faces[2].includes("unicode-range"));
  assert.ok(html.includes('href="/core.woff2" rel="preload"'));
});

test(
  "one browser pass keeps two families, their preloads and their audits independent",
  { timeout: 120000 },
  async (t) => {
    const c = await prepare(t);
    await mkdir(path.join(c.input, "_astro"));
    const source = "/_astro/clock.woff2";
    const font = {
      variable: "--clock",
      license: path.join(c.cache, "clock-license.txt"),
      rules: [{ selector: "time", weights: [400], value: { literal: "0123456789:" } }],
    };
    c.additionalFonts = [font];
    await mkdir(c.cache);
    await writeFile(c.license, "Body license");
    await writeFile(font.license, "Clock license");
    writeFixture(resolveAsset(c.input, url));
    writeFixture(resolveAsset(c.input, source));
    for (const item of c.articles) {
      const html = markup("한글 office")
        .replace(
          "</head>",
          '<style>@font-face{font-family:"Demo Clock";src:url("' +
            source +
            '") format("woff2");font-weight:400;font-style:normal;}' +
            ':root{--clock:"Demo Clock",monospace}time{font-family:var(--clock)}</style>' +
            '<link rel="preload" as="font" crossorigin href="' +
            source +
            '"></head>',
        )
        .replace("<body>", "<body><time>12:13</time>");
      const output = resolveArticle(c.input, item.url);
      await mkdir(path.dirname(output), { recursive: true });
      await writeFile(output, html);
    }
    assert.throws(() => normalize({ ...c, additionalFonts: [font, font] }), /Duplicate/);
    const report = await build(c);
    const family = report.additionalFonts[0];
    assert.equal(report.cache.checked, 2);
    assert.equal(report.cache.generated, 2);
    assert.notEqual(family.license, report.license);
    assert.equal(family.variable, "--clock");
    for (const article of report.articles) {
      const clock = article.additionalFonts[font.variable];
      assert.equal(clock.loaded.length, 1);
      assert.notEqual(clock.loaded[0], article.loaded[0]);
      assert.ok(clock.requested["400"].includes("9") && !clock.requested["400"].includes("한"));
      assert.ok(article.requested["400"].includes("한") && !article.requested["400"].includes("9"));
      const page = await readFile(resolveArticle(path.join(c.output, "site"), article.url), "utf8");
      for (const asset of [clock.loaded[0], article.loaded[0]])
        assert.ok(page.includes('href="' + asset + '"'));
      assert.ok(page.includes(report.license) && page.includes(family.license));
    }
    const proof = await audit(c.output);
    assert.equal(proof.totals.missing, 0);
    assert.equal(proof.additionalFonts[0].totals.missing, 0);
    assert.equal(proof.additionalFonts[0].totals.articles, 2);
    const check = await verify(c);
    assert.deepEqual(check.failures, []);
    assert.ok(
      check.results.every((a) =>
        a.frames.every((f) => f.target.additionalFonts[font.variable].bytes > 0),
      ),
    );
    const warm = await build(c);
    assert.deepEqual(warm.articles, report.articles);
    assert.deepEqual(warm.cache, { scanHits: 2, reused: 2, generated: 0, checked: 0 });
    await assert.rejects(verify({ ...c, additionalFonts: [] }), /Stale/);
    await writeFile(font.license, "Changed");
    await assert.rejects(verify(c), /Changed license/);
    const asset = report.articles[0].additionalFonts[font.variable].loaded[0];
    await writeFile(resolveAsset(path.join(c.output, "site"), asset), "corrupt");
    await assert.rejects(audit(c.output), /Rust worker exited/);
  },
);

test("rejects ambiguous or unsupported Astro declarations", () => {
  const doc = markup("글");
  for (const [a, b] of [
    [url, "https://example.org/font.woff2"],
    ["font-style:normal", "font-style:italic"],
    ["font-weight:400", "font-weight:100 900"],
    ["font-weight:400", "font-weight:400;unicode-range:U+41"],
    ["--body-font:", "--other:"],
  ]) {
    assert.throws(() => planPage(doc.replace(a, b), property));
  }
  assert.throws(() => planPage(doc, property).render({}, "Bad", {}, "/license.txt"), /preloaded/);
});

test("rejects overlap, escape, duplicate routes, symlinks and unmanaged output", async (t) => {
  const c = await prepare(t);
  for (const u of [
    "/../",
    "/x/%2fetc/",
    "/a/%2e%2e/",
    "//offsite/",
    "https://example.org/",
    "/bad?q=1/",
    "/a\\b/",
  ])
    assert.throws(() => normalize({ ...c, articles: [{ url: u }] }));
  assert.throws(() => normalize({ ...c, output: path.join(c.input, "out") }), /disjoint/);
  assert.throws(
    () => normalize({ ...c, articles: [{ url: "/글/" }, { url: "/%EA%B8%80/" }] }),
    /Duplicate/,
  );
  await mkdir(c.output);
  await writeFile(path.join(c.output, "keep"), "valuable");
  await assert.rejects(build(c), /unmanaged/);
  assert.equal(await readFile(path.join(c.output, "keep"), "utf8"), "valuable");
  await symlink(c.output, path.join(c.input, "link"));
  await assert.rejects(build({ ...c, output: c.output + "2" }), /Unsupported entry/);
});

test(
  "cold, cached, edited and failed builds, live fallback for unknown glyphs and a missing subset",
  { timeout: 120000 },
  async (t) => {
    const c = await prepare(t);
    await mkdir(path.join(c.input, "_astro"));
    await writeFile(c.license, "Test fixture license");
    await writeFile(path.join(c.input, "index.html"), "Unselected home.");
    await page(c, "/글/", "한글 office");
    await page(c, "/two/", "한글 office");
    writeFixture(resolveAsset(c.input, url));
    const source = await readFile(resolveArticle(c.input, "/글/"), "utf8");
    const first = await build(c);
    assert.equal(first.cache.generated, 1);
    assert.equal(first.cache.checked, 2);
    assert.equal(first.articles[0].assets[400][0].url, first.articles[1].assets[400][0].url);
    assert.equal(await readFile(resolveArticle(c.input, "/글/"), "utf8"), source);
    assert.equal(
      await readFile(path.join(c.output, "site/index.html"), "utf8"),
      "Unselected home.",
    );
    assert.equal(
      await readFile(resolveAsset(path.join(c.output, "site"), first.license), "utf8"),
      "Test fixture license",
    );
    const warm = await build(c);
    assert.deepEqual(warm.cache, { scanHits: 2, reused: 1, generated: 0, checked: 0 });
    assert.deepEqual(warm.articles, first.articles);
    for (const overrides of [
      { features: "text" },
      { widths: [390] },
      { rules: [] },
      { strategy: { mode: "page", maxRatio: 1.5 } },
      { strategy: { mode: "page", weights: [400] } },
    ])
      await assert.rejects(verify({ ...c, ...overrides }), /Stale Geulzip report/);
    const files = await readdir(path.join(c.cache, "observations"));
    const observed = JSON.parse(
      await readFile(path.join(c.cache, "observations", files[0]), "utf8"),
    ).value.profiles[property].by[400];
    for (const letter of "한글안녕폰트+- xXo\u00a0") assert.ok(observed.includes(letter), letter);
    c.articles[1].verificationClock = "virtual";
    await page(
      c,
      "/two/",
      '한글 office 홈<astro-island client="only" ssr></astro-island>' +
        '<script>setTimeout(() => { document.querySelector("astro-island").removeAttribute("ssr");' +
        'document.querySelector("article").style.minHeight="221px"; }, 400)</script>',
    );
    const next = await build(c);
    assert.equal(next.cache.scanHits, 1);
    assert.equal(next.cache.generated, 1);
    assert.equal(next.articles[0].assets[400][0].url, first.articles[0].assets[400][0].url);
    assert.notEqual(next.articles[1].assets[400][0].url, first.articles[1].assets[400][0].url);
    const result = await verify(c);
    assert.equal(result.views, 4);
    for (const { ref, target } of result.results[1].frames) {
      for (const sample of [ref, target]) {
        assert.equal(sample.frame.bodyHeight, 221);
        assert.deepEqual(sample.settling.slice(-3), Array(3).fill(sample.frame.digest));
      }
    }
    assert.equal(result.integrity.unchanged, 2);

    const site = path.join(c.output, "site");
    const small = first.articles[0].assets[400][0].url;
    assert(small.startsWith(assetRoot));
    const b = await chromium.launch();
    try {
      for (const missing of [undefined, small]) {
        const s = await serve(site, true, missing);
        const p = await openPage(b, 390);
        const log = trackFonts(p);
        try {
          await ready(p, s.origin + first.articles[0].url);
          assert(log.requests.has(small));
          assert.equal(log.requests.has(url), !!missing);
          if (!missing) {
            await p.evaluate(() => document.querySelector("p").append("힣"));
            await settled(p);
            assert(log.requests.has(url));
          }
          assert.deepEqual(await rejectedFonts(p), []);
        } finally {
          await p.context().close();
          s.close();
        }
      }
    } finally {
      await b.close();
    }
    const backup = await readFile(path.join(c.output, "geulzip.json"));
    await writeFile(
      resolveArticle(c.input, "/two/"),
      "<html><head></head><body>Broken</body></html>",
    );
    await assert.rejects(build(c), /Expected one Astro/);
    assert.deepEqual(await readFile(path.join(c.output, "geulzip.json")), backup);
    await assert.rejects(verify(c), /Stale article/);
  },
);

test(
  "a weight added only by a rule stays idle until the UI needs it",
  { timeout: 90000 },
  async (t) => {
    const c = await prepare(t);
    c.articles = [{ url: "/one/" }];
    c.rules = [
      { selector: "p", weights: [400, 900] },
      { selector: "p", weights: [900], value: { literal: "+" } },
    ];
    await mkdir(path.join(c.input, "_astro"));
    await writeFile(c.license, "Test fixture license");
    const bold = "/_astro/bold.woff2";
    for (const [w, u] of [
      ["400", url],
      ["900", bold],
    ]) {
      writeFixture(resolveAsset(c.input, u), w);
    }
    await page(c, "/one/", "한글 office");
    const file = resolveArticle(c.input, "/one/");
    const text = markup("한글 office").replace(
      ":root{",
      '@font-face{font-family:"Fixture Embedded";src:url(' +
        bold +
        ') format("woff2");font-style:normal;font-weight:900}:root{',
    );
    await writeFile(file, text);
    const report = await build(c);
    const entry = report.articles[0];
    assert.deepEqual(entry.reserveWeights, ["900"]);
    assert.equal(entry.compiledBytes, entry.assets[400][0].bytes);
    assert.equal(entry.originalBytes, report.original[400].bytes);
    assert.equal((await verify(c)).reserveLoads.length, 0);
    const b = await chromium.launch();
    const s = await serve(path.join(c.output, "site"));
    try {
      const p = await openPage(b, 390);
      const net = trackFonts(p);
      await ready(p, s.origin + entry.url);
      assert(net.requests.has(entry.assets[400][0].url));
      assert(!net.requests.has(entry.assets[900][0].url));
      await p.evaluate(() => (document.querySelector("p").style.fontWeight = "900"));
      await settled(p);
      assert(net.requests.has(entry.assets[900][0].url));
      assert(!net.requests.has(bold));
      await p.context().close();
    } finally {
      s.close();
      await b.close();
    }
    const old = await readFile(resolveAsset(c.input, bold));
    await writeFile(resolveAsset(c.input, bold), old.subarray(0, 50));
    await assert.rejects(verify(c), /Unrelated file changed/);
    await writeFile(resolveAsset(c.input, bold), old);
    await writeFile(resolveAsset(path.join(c.output, "site"), entry.assets[900][0].url), "broken");
    await assert.rejects(verify(c), /changed font asset/);
    await writeFile(c.output + ".lock", "test");
    await assert.rejects(build(c), { code: "EEXIST" });
    assert.equal(await readFile(c.output + ".lock", "utf8"), "test");
  },
);

test("the compact feature policy refuses typography outside its contract", async (t) => {
  const c = await prepare(t);
  c.articles = [{ url: "/" }];
  c.features = "text";
  await mkdir(path.join(c.input, "_astro"));
  await writeFile(c.license, "Fixture copyright");
  writeFixture(resolveAsset(c.input, url));
  const file = resolveArticle(c.input, "/");
  const example = (style) => markup("office 1/2 한글").replace("<p ", '<p style="' + style + '" ');
  await writeFile(file, example("font-variant-numeric:tabular-nums"));
  const r = await build(c);
  assert.equal(r.planning.features, "text");
  for (const css of [
    "font-variant-numeric:diagonal-fractions",
    "font-feature-settings:'ss01'",
    "font-variant-caps:small-caps",
  ]) {
    await writeFile(file, example(css));
    await assert.rejects(build(c), (e) => /Use features: "all"/.test(e.cause?.message));
    assert.deepEqual(JSON.parse(await readFile(path.join(c.output, "geulzip.json"), "utf8")), r);
  }
  const full = await build({ ...c, features: "all" });
  assert.equal(full.planning.features, "all");
});

test(
  "linked static symbols are scoped, cached and audited only where used",
  { timeout: 120000 },
  async (t) => {
    const c = await prepare(t);
    const css = "/_astro/symbols.css",
      face = "/_astro/symbols.woff2",
      root = path.join(c.output, "site");
    const link = { url: css, family: "Symbols", selector: ".formula", style: "italic" };
    const additional = { variable: "--symbols", linked: link, license: c.license };
    c.additionalFonts = [additional];
    await mkdir(path.join(c.input, "_astro"));
    await writeFile(c.license, "Test family license");
    writeFixture(resolveAsset(c.input, url));
    writeFixture(resolveAsset(c.input, face));
    const declarations =
      "@font-face{font-family:Symbols;font-style:italic;font-weight:400;src:url(" +
      face +
      ')format("woff2"),url(/_astro/symbols.woff)format("woff")}' +
      ".formula{font:italic 14px/1.3 Symbols,monospace}.formula .s{font-family:Symbols}";
    await writeFile(resolveAsset(c.input, css), declarations);
    const source = (i) =>
      markup("한글 office")
        .replace("</head>", '<link rel="stylesheet" href="' + css + '"></head>')
        .replace(
          "</article>",
          (i === 0 ? '<span class="formula">f<span class="s">i</span>ABC</span>' : "") +
            "</article>",
        );
    for (const [i, a] of c.articles.entries()) {
      const dest = resolveArticle(c.input, a.url);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, source(i));
    }
    assert.throws(() => normalize({ ...c, linked: link }), /primary/);
    for (const part of [
      { url: "https://example.org/foo.css" },
      { family: "A{B" },
      { style: "oblique" },
    ]) {
      assert.throws(() =>
        normalize({ ...c, additionalFonts: [{ ...additional, linked: { ...link, ...part } }] }),
      );
    }
    const report = await build(c);
    const [used, empty] = report.articles.map((r) => r.additionalFonts[additional.variable]);
    assert.equal(used.loaded.length, 1);
    assert.match(used.requested[400], /ABC/);
    assert.ok([" ", "-", "x", "X", "o", "\u00a0"].every((s) => used.requested[400].includes(s)));
    assert.deepEqual(empty.assets, {});
    assert.deepEqual(empty.loaded, []);
    const [a, b] = await Promise.all(
      c.articles.map((r) => readFile(resolveArticle(root, r.url), "utf8")),
    );
    assert.ok(a.includes("@layer{.formula{font:italic 14px/1.3 var(--symbols),monospace}}"));
    assert.ok(a.includes(".formula{font-family:var(--symbols),monospace}"));
    assert.ok(a.includes("font-style:italic"));
    assert.ok(a.includes(used.loaded[0]) && a.includes(face));
    assert.ok(!b.includes("--symbols"));
    assert.equal(a.split("</head>")[1], source(0).split("</head>")[1]);
    assert.equal(await readFile(resolveAsset(root, css), "utf8"), declarations);
    assert.deepEqual((await verify(c)).failures, []);
    const check = await audit(c.output);
    assert.equal(check.additionalFonts[0].totals.articles, 1);
    assert.equal(check.additionalFonts[0].totals.missing, 0);
    await writeFile(resolveArticle(c.input, c.articles[0].url), source(1));
    const absent = await build(c);
    assert.equal(absent.additionalFonts[0].planning.candidateCount, 0);
    assert.equal((await audit(c.output)).additionalFonts[0].totals.fonts, 0);
    assert.equal(absent.cache.scanHits, 1);
    await writeFile(
      resolveAsset(c.input, css),
      declarations.replace(face, "https://example.org/font.woff2"),
    );
    await assert.rejects(build(c), /local WOFF2/);
    await writeFile(
      resolveAsset(c.input, css),
      declarations.replace("font-weight:400", "font-weight:100 900"),
    );
    await assert.rejects(build(c), /fixed linked weights/);
  },
);
