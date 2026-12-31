// One real browser cache per variant. Network interception is intentionally
// avoided here because Playwright routing disables the HTTP cache.
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { layout, openPage, ready } from "../dist/browser.js";
import { atomic, hash, normalize, readReportFile, resolveArticle, tree } from "../dist/paths.js";
import { serve } from "../dist/server.js";

const { values } = parseArgs({
  options: {
    config: { type: "string", default: "geulzip.config.mjs" },
    locale: { type: "string", default: "ko" },
  },
});
if (!/^[A-Za-z0-9_-]+$/.test(values.locale)) throw Error("Invalid locale");
const config = normalize((await import(pathToFileURL(path.resolve(values.config)).href)).default);
const report = await readReportFile(config.output);
const rows = report.articles.filter((a) => a.locale === values.locale && a.kind !== "page");
if (!rows.length) throw Error("No articles in " + values.locale);
const site = path.join(config.output, "site");
for (const root of [config.input, site]) await tree(root);
if (config.articles.map((a) => a.url).join() !== report.articles.map((a) => a.url).join())
  throw Error("Rebuild after changing the article order");
const width = config.widths[0];
const originals = new Map(Object.values(report.original).map((f) => [f.url, f]));
const browser = await chromium.launch();

async function readSeries(compiled) {
  const root = compiled ? site : config.input;
  const server = await serve(root);
  const visits = [];
  let cumulative = 0;
  try {
    const page = await openPage(browser, width);
    try {
      await page.addInitScript(() => performance.setResourceTimingBufferSize(4096));
      for (const article of [...rows, rows[0]]) {
        const digest = hash(await readFile(resolveArticle(root, article.url)));
        if (digest !== (compiled ? article.outputHash : article.sourceHash))
          throw Error("Stale article " + article.url);
        await ready(page, server.origin + article.url);
        await layout(page, config.contentSelector);
        const assets = new Map(
          Object.values(article.assets)
            .flat()
            .map((f) => [f.url, f]),
        );
        const resources = await page.evaluate(() =>
          performance
            .getEntriesByType("resource")
            .filter((r) => r.name.endsWith(".woff2"))
            .map((r) => ({
              url: new URL(r.name).pathname,
              bytes: r.encodedBodySize,
              transfer: r.transferSize,
            })),
        );
        const fonts = resources.filter((r) => originals.has(r.url) || assets.has(r.url));
        if (
          !fonts.length ||
          fonts.some((r) => (compiled ? assets : originals).get(r.url)?.bytes !== r.bytes)
        )
          throw Error("Missing, changed or unexpected font at " + article.url);
        const network = fonts.filter((r) => r.transfer > 0);
        const increment = network.reduce((n, r) => n + r.bytes, 0);
        if (!visits.length && !increment) throw Error("First visit did not start cold");
        cumulative += increment;
        visits.push({
          url: article.url,
          increment,
          cumulative,
          network: network.length,
          cache: fonts.length - network.length,
          fonts,
        });
      }
    } finally {
      await page.context().close();
    }
  } finally {
    server.close();
  }
  return visits;
}

try {
  const original = await readSeries(false);
  const geulzip = await readSeries(true);
  const i = rows.findIndex((_, index) => geulzip[index].cumulative > original[index].cumulative);
  const result = {
    articleHash: hash(JSON.stringify(report.articles)),
    engine: browser.version(),
    width,
    locale: values.locale,
    articles: rows.length,
    policy:
      "Manifest order followed by a revisit of the first page. New context per variant. /_astro/ immutable. No site scripts. Font response bodies only.",
    firstOver: i < 0 ? null : i + 1,
    visits: { original, geulzip },
  };
  const dest = path.join(config.cache, "series-" + values.locale + ".json");
  await atomic(dest, JSON.stringify(result, null, 2) + "\n");
  console.log(
    rows.length,
    "articles, cumulative font bytes",
    original.at(-2).cumulative,
    "→",
    geulzip.at(-2).cumulative,
  );
  console.log("First higher cumulative cost", result.firstOver ?? "none");
  console.log(
    "Revisit, additional bytes",
    original.at(-1).increment,
    "→",
    geulzip.at(-1).increment,
  );
  console.log(dest);
} finally {
  await browser.close();
}
