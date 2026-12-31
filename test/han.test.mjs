import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { ideographs, hanPlan } from "../dist/han.js";
import { assetRoot, hash, normalize, resolveAsset } from "../dist/paths.js";

test("inherits only missing Han per primary weight, retaining UI and run boundaries", () => {
  const source = {
    by: { 400: "ABC韓日한𠮷。か本", 700: "日本韓" },
    chrome: { 400: "A韓日", 700: "本韓" },
    runs: { 400: ["A韓日한𠮷。か本", "日日"], 700: ["日本韓"] },
  };
  const page = { 400: [{ text: "ABC韓한" }, { text: "。か" }], 700: [{ text: "日" }] };
  const coverage = new Set([..."日本韓𠮷"].map((c) => c.codePointAt(0)));
  assert.deepEqual(ideographs(source, page, coverage), {
    by: { 100: "日本韓𠮷" },
    chrome: { 100: "日本韓" },
    runs: { 100: ["日", "𠮷", "本", "日日", "本韓"] },
    computed: ["100"],
  });
  assert.deepEqual(
    ideographs(
      source,
      { 400: [{ text: source.by[400] }], 700: [{ text: source.by[700] }] },
      coverage,
    ),
    {
      by: {},
      chrome: {},
      runs: {},
      computed: [],
    },
  );
});

const family = "Local JP Variable",
  url = "/_astro/jp.css";
const link = '<link rel="stylesheet" href="' + url + '">';
const html =
  '<!doctype html><html><head><style>body{font-family:"Primary","' +
  family +
  '"}</style>' +
  link +
  "</head><body>日</body></html>";
const rule = (spec, file = "one") =>
  '@font-face{font-family:"' +
  family +
  '";font-style:normal;font-display:swap;font-weight:100 900;src:url("/_astro/' +
  file +
  '.woff2") format("woff2-variations");unicode-range:' +
  spec +
  "}";
const original = rule("U+65E5,U+672C,U+8A9D-8A9F") + rule("U+3000-30FF", "two");
const files = {
  100: [{ text: "日", unicodeRange: "U+65E5", url: "/_astro/geulzip/active.woff2" }],
};
const license = "/_astro/geulzip/notices.txt";

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "geulzip-han-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = path.join(root, "dist"),
    source = path.join(root, "master.woff2");
  await mkdir(resolveAsset(input, assetRoot), { recursive: true });
  // This fixture exercises only the CSS planner. Rust checks real WOFF2s during audit.
  await writeFile(source, "master");
  for (const id of ["one", "two"])
    await writeFile(resolveAsset(input, "/_astro/" + id + ".woff2"), id);
  const hanFallback = { url, family, locale: "ja", source };
  return {
    input,
    hanFallback,
    async plan(css = original) {
      await writeFile(resolveAsset(input, url), css);
      return hanPlan(input, hanFallback);
    },
  };
}

test("keeps active, reserved and untouched ranges disjoint, without speculative preload", async (t) => {
  const f = await fixture(t),
    plan = await f.plan();
  assert.deepEqual(plan.preload, []);
  const backup = assetRoot + hash("master") + ".woff2";
  assert.equal(plan.urls[100], backup);
  assert.equal(await readFile(resolveAsset(f.input, backup), "utf8"), "master");
  assert.equal(plan.render(html, {}, license), html);
  assert.throws(() => plan.render(html, files, license), /No prepared/);
  const sheet = await plan.prepare("日本日");
  assert.equal(sheet.shards.length, 1);
  assert.equal(sheet.shards[0].text, "日本");
  assert.equal(sheet.shards[0].sha256, hash("one"));
  const linked = await readFile(resolveAsset(f.input, sheet.url), "utf8");
  assert.equal(linked, rule("U+8A9D-8A9F") + rule("U+3000-30FF", "two"));
  assert.equal(sheet.url, assetRoot + hash(linked) + ".css");
  assert.equal(await readFile(resolveAsset(f.input, url), "utf8"), original);
  const out = plan.render(html, files, license);
  assert.ok(
    out.includes(
      'url(/_astro/geulzip/active.woff2) format("woff2"),url(' +
        backup +
        ') format("woff2");unicode-range:U+65E5}',
    ),
  );
  assert.ok(out.includes('url(/_astro/one.woff2) format("woff2");unicode-range:U+672C}'));
  assert.equal(out.match(/@font-face/g).length, 2);
  assert.ok(out.indexOf("U+672C") < out.indexOf(sheet.url));
  assert.ok(out.includes(license));
  assert.ok(!out.includes(url) && !out.includes("preload"));
  assert.ok(out.endsWith("</head><body>日</body></html>"));
  for (const changed of [
    html.replace(link, ""),
    html.replace(link, link + link),
    html.replace(family, "Other"),
  ]) {
    assert.throws(() => plan.render(changed, files, license), /Expected one plain/);
  }
});

test("keeps Han outside the stylesheet on the existing system fallback", async (t) => {
  const f = await fixture(t);
  const plan = await f.plan();
  const profile = {
    by: { 400: "日华侨创本" },
    chrome: { 400: "日华" },
    runs: { 400: ["日华侨创本", "日本"] },
  };
  const active = ideographs(profile, {}, plan.coverage);
  assert.deepEqual(active, {
    by: { 100: "日本" },
    chrome: { 100: "日" },
    runs: { 100: ["日", "本", "日本"] },
    computed: ["100"],
  });
  assert.deepEqual(ideographs(profile, { 400: [{ text: "日本" }] }, plan.coverage), {
    by: {},
    chrome: {},
    runs: {},
    computed: [],
  });
  const sheet = await plan.prepare(active.by[100]);
  assert.equal(sheet.shards[0].text, "日本");
});

test("keeps the original linked stylesheet if the locale uses no eligible Han", async (t) => {
  const f = await fixture(t);
  const plan = await f.plan();
  const sheet = await plan.prepare("");
  assert.deepEqual(sheet.shards, []);
  assert.equal(await readFile(resolveAsset(f.input, sheet.url), "utf8"), original);
  assert.equal(plan.render(html, {}, license), html);
});

test("rejects ambiguous, malformed, missing or remote Han shard definitions", async (t) => {
  const f = await fixture(t);
  for (const [css, reason] of [
    [rule("U+65E5") + rule("U+65E5", "two"), /Ambiguous/],
    [rule("U+672C"), /Incomplete/],
    [rule("U+65??"), /Unsupported/],
    [rule("U+672C-65E5"), /Invalid/],
    [rule("U+110000"), /Invalid/],
    [rule("U+65E5").replace("100 900", "400"), /dedicated/],
    [rule("U+65E5").replace('url("/_astro/', 'url("https://example.invalid/'), /local sharded/],
    [rule("U+65E5", "../outside/../one"), /Unsafe local/],
    [original + "p{color:red}", /dedicated/],
  ])
    await assert.rejects(async () => (await f.plan(css)).prepare("日"), reason);
  const plan = await f.plan(rule("U+65E5"));
  const only = await plan.prepare("日");
  assert.equal(await readFile(resolveAsset(f.input, only.url), "utf8"), "");
});

test("requires a dedicated fallback tied to a locale and local stylesheet", async (t) => {
  const { input, hanFallback } = await fixture(t);
  const companion = { variable: "--jp", license: "jp.txt", hanFallback };
  const config = {
    input,
    output: input + "-out",
    cache: input + "-cache",
    variable: "--body",
    license: "body.txt",
    articles: [{ url: "/", locale: "ja" }],
  };
  const prepare = (changes) =>
    normalize({ ...config, additionalFonts: [{ ...companion, ...changes }] });
  assert.deepEqual(prepare({}).additionalFonts[0].hanFallback, hanFallback);
  assert.throws(() => normalize({ ...config, hanFallback }), /primary/);
  for (const change of [
    { locale: "" },
    { family: "Unsafe; CSS" },
    { url: "//example.invalid/font.css" },
    { source: "" },
  ])
    assert.throws(() => prepare({ hanFallback: { ...hanFallback, ...change } }), /sharded/);
  assert.throws(() => prepare({ linked: { family: "Latin", url } }), /sharded/);
  assert.throws(() => prepare({ rules: [{ selector: "div", weights: [400] }] }), /sharded/);
});
