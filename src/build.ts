import path from "node:path";
import { performance } from "node:perf_hooks";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { chromium, type Browser } from "playwright";
import { inspectFonts } from "./audit.js";
import { planPage, readSources } from "./astro.js";
import { linkedPlan } from "./linked.js";
import { hanPlan, ideographs } from "./han.js";
import { observe, sameLayout } from "./browser.js";
import { workerInfo, subset } from "./engine.js";
import { stage } from "./publish.js";
import { serve } from "./server.js";
import {
  assetRoot,
  atomic,
  configurationHash,
  hash,
  normalize,
  parallel,
  resolveArticle,
  resolveAsset,
} from "./paths.js";
import type {
  Asset,
  Article,
  FontReport,
  FontSettings,
  FontUsage,
  ByWeight,
  Config,
  Observation,
  Report,
  ReportEntry,
  Settings,
} from "./types.js";

async function cached<T>(file: string, key: string): Promise<T | undefined> {
  try {
    const entry = JSON.parse(await readFile(file, "utf8"));
    if (entry.key === key && entry.hash === hash(JSON.stringify(entry.value))) return entry.value;
  } catch (e) {
    if (!(e instanceof SyntaxError) && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
async function save(file: string, key: string, value: unknown) {
  await atomic(file, JSON.stringify({ key, hash: hash(JSON.stringify(value)), value }));
}

async function scanSignature(site: string, files: string[], settings: Settings, browser: Browser) {
  const css = await parallel(
    files.filter((f) => f.endsWith(".css")),
    8,
    async (f) => [f, hash(await readFile(path.join(site, f)))],
  );
  const modules = await Promise.all(
    ["collect", "browser", "server", "build", "astro", "linked", "han"].map(async (m) =>
      hash(await readFile(new URL("./" + m + ".js", import.meta.url))),
    ),
  );
  const { variable, widths, contentSelector, rules, features } = settings;
  return hash(
    JSON.stringify({
      browser: browser.version(),
      os: [process.platform, process.arch],
      modules,
      css,
      variable,
      widths,
      contentSelector,
      rules,
      features,
      additionalFonts: settings.additionalFonts.map(({ variable, features, rules, linked }) => ({
        variable,
        linked,
        features,
        rules,
      })),
    }),
  );
}

type Candidate = { html: string; profile: Observation; key: string };

async function loadFamily(site: string, html: string, options: FontSettings) {
  const license = await readFile(options.license);
  if (!license.toString().trim()) throw Error("Supply the font copyright and license notices");
  const linked = options.linked
    ? await linkedPlan(site, options.linked, options.variable)
    : undefined;
  const han = options.hanFallback ? await hanPlan(site, options.hanFallback) : undefined;
  const first = han ?? linked ?? planPage(html, options.variable);
  const sources = await readSources(site, first.urls);
  if (han) sources[100].axis = "wght";
  const weights = Object.keys(sources).map(Number);
  const signature = hash(JSON.stringify(Object.values(sources).map((s) => [s.url, s.sha256])));
  return {
    first,
    sources,
    license,
    signature,
    options,
    linked,
    han,
    alias: "Geulzip-" + signature.slice(0, 20),
    capture(html: string, url: string) {
      const { variable, rules, features } = options;
      const plan = linked ?? planPage(html, variable);
      if (plan.family !== first.family || JSON.stringify(plan.urls) !== JSON.stringify(first.urls))
        throw Error("Inconsistent Astro font family at " + url);
      return {
        variable,
        family: plan.family,
        weights,
        preload: plan.preload,
        rules,
        features,
        linked: options.linked,
      };
    },
  };
}
type Family = Awaited<ReturnType<typeof loadFamily>>;

async function encodeFamily(input: Family, pages: Candidate[], config: Settings, site: string) {
  const { options, license, sources, first } = input;
  const { variable } = options;
  const result = await subset(
    sources,
    pages.map((c) => c.profile.profiles[variable]),
    { ...config, ...options },
    resolveAsset(site, assetRoot),
  );
  const licenseUrl = assetRoot + "license-" + hash(license) + ".txt";
  await writeFile(resolveAsset(site, licenseUrl), license);
  const report: FontReport = {
    variable,
    family: first.family,
    license: licenseUrl,
    planning: result.planning,
    original: Object.fromEntries(
      Object.entries(sources).map(([k, { path: _path, ...data }]) => [k, data]),
    ),
  };
  if (input.han) {
    const repertoire = pages.map((c) => c.profile.profiles[variable].by[100] ?? "").join("");
    report.hanSheet = await input.han.prepare(repertoire);
  }
  return { ...input, result, report };
}
type Encoded = Awaited<ReturnType<typeof encodeFamily>>;

function pageUsage(
  family: Encoded,
  observation: Observation,
  article: Article,
  i: number,
  primary: boolean,
) {
  const { sources, options, result } = family;
  const profile = observation.profiles[options.variable];
  const assets: ByWeight<Asset[]> = {};
  for (const [weight, parts] of Object.entries(result.pages[i])) {
    if (!parts.length || parts.length > 2) throw Error("Unexpected part count");
    const seen = new Set<string>();
    assets[weight] = parts.map((artifact) => {
      if (!sources[weight] || !/^[a-f0-9]{64}$/.test(artifact.sha256))
        throw Error("Invalid font worker response");
      for (const c of artifact.text) {
        if (seen.has(c)) throw Error("Overlapping optimized ranges for " + article.url);
        seen.add(c);
      }
      return { ...artifact, url: assetRoot + artifact.sha256 + ".woff2" };
    });
  }
  const reserveWeights = Object.keys(assets).filter((w) => !profile.computed.includes(w));
  const expected = Object.entries(sources).filter(
    ([w, s]) => observation.requested.includes(s.url) && !reserveWeights.includes(w),
  );
  const shards =
    family.report.hanSheet?.shards.filter((s) => observation.requested.includes(s.url)) ?? [];
  if (shards.length && assets[100]) expected.push(["100", sources[100]]);
  if ((primary && !expected.length) || expected.some(([w]) => !assets[w]))
    throw Error("Incomplete weight coverage for " + options.variable + " at " + article.url);
  const usage: FontUsage = {
    assets,
    requested: profile.by,
    runs: profile.runs,
    chrome: profile.chrome,
    loaded: [],
    reserveWeights,
    originalBytes: family.han
      ? assets[100]
        ? shards.reduce((n, s) => n + s.bytes, 0)
        : 0
      : expected.reduce((n, [, s]) => n + s.bytes, 0),
    compiledBytes: 0,
  };
  return { usage, expected: expected.map(([w]) => w).sort() };
}

function recordUsage(entry: FontUsage, expected: string[], requests: string[], url: string) {
  const all = Object.entries(entry.assets).flatMap(([w, parts]) => parts.map((p) => ({ w, ...p })));
  const loaded = all.filter((s) => requests.includes(s.url));
  const actual = [
    ...new Set(loaded.map((s) => s.w).filter((w) => !entry.reserveWeights.includes(w))),
  ].sort();
  if (expected.join() !== actual.join())
    throw Error(
      "Unexpected font weights on " + decodeURI(url) + " " + JSON.stringify({ expected, actual }),
    );
  entry.loaded = loaded.map((s) => s.url).sort();
  entry.compiledBytes = loaded.reduce((n, s) => n + s.bytes, 0);
  if (entry.originalBytes && all.reduce((n, s) => n + s.bytes, 0) >= entry.originalBytes)
    throw Error("No font savings on " + url);
}

async function compileSite(
  dir: string,
  files: string[],
  config: Settings,
  progress: (s: string) => void,
): Promise<Report> {
  const { cache, articles, jobs } = config;
  const start = performance.now();
  let last = start;
  const timesMs: Record<string, number> = {};
  function elapsed(name: string) {
    const now = performance.now();
    timesMs[name] = Math.round(now - last);
    last = now;
  }
  const site = path.join(dir, "site");
  const inspectHtml = (url: string) => readFile(resolveArticle(site, url), "utf8");
  const initial = await inspectHtml(articles[0].url);
  await mkdir(resolveAsset(site, assetRoot), { recursive: true });
  const inputs = await Promise.all(
    [config, ...config.additionalFonts].map((f) => loadFamily(site, initial, f)),
  );
  const urls = inputs.flatMap((f) => Object.values(f.first.urls));
  const fontUrls = new Set(urls);
  if (
    fontUrls.size !== urls.length ||
    new Set(inputs.map((f) => f.first.family)).size !== inputs.length
  )
    throw Error("Use distinct font families and source URLs");
  const signatures = inputs.map((f) => f.signature);
  const browser = await chromium.launch();
  let scans = 0,
    checked = 0;
  try {
    const common = await scanSignature(site, files, config, browser);
    const origin = await serve(site);
    let candidates: Candidate[];
    try {
      progress(
        "Collecting glyphs from " + articles.length + " pages for " + inputs.length + " families",
      );
      candidates = await parallel(articles, jobs, async ({ url, contentSelector }) => {
        const html = await inspectHtml(url);
        const key = hash(JSON.stringify([common, signatures, url, hash(html), contentSelector]));
        const file = path.join(cache, "observations", key + ".json");
        let profile = await cached<Observation>(file, key);
        if (!profile) {
          scans++;
          profile = await observe(
            browser,
            origin.origin,
            url,
            config,
            inputs.filter((f) => !f.han).map((f) => f.capture(html, url)),
          );
          await save(file, key, profile);
        }
        return { html, key, profile };
      });
    } finally {
      origin.close();
    }
    elapsed("scan");
    // Each planner receives its own weights, font sources, policies and text runs.
    // Keep the worker concurrency bound independent of the family count.
    const families: Encoded[] = [];
    for (const input of inputs) {
      progress(
        "Compiling " +
          input.options.variable +
          " · " +
          input.options.strategy.mode +
          " (" +
          scans +
          " new scans)",
      );
      const { han } = input;
      if (han && input.options.hanFallback) {
        const { locale } = input.options.hanFallback;
        const select = (i: number, coverage: ReadonlySet<number>) =>
          ideographs(
            candidates[i].profile.profiles[config.variable],
            families[0].result.pages[i],
            coverage,
          );
        const requested = candidates
          .map((_, i) =>
            articles[i].locale === locale ? (select(i, han.coverage).by[100] ?? "") : "",
          )
          .join("");
        const coverage = await han.available(requested, input.sources, config.jobs);
        candidates.forEach(({ profile }, i) => {
          profile.profiles[input.options.variable] =
            articles[i].locale === locale
              ? select(i, coverage)
              : { by: {}, runs: {}, chrome: {}, computed: [] };
        });
      }
      families.push(await encodeFamily(input, candidates, config, site));
    }
    const [primary, ...additional] = families;
    if (additional.some((f) => f.result.engine !== primary.result.engine))
      throw Error("Font worker changed during build");
    elapsed("subset");

    const outputs = await parallel(candidates, jobs, async (candidate, i) => {
      const article = articles[i];
      let html = candidate.html;
      const records = families.map((f, j) => {
        const { usage, expected } = pageUsage(f, candidate.profile, article, i, j === 0);
        // Recompute source spans after replacing the previous family's style and preload.
        const args = [usage.assets, f.alias, f.result.ranges[i], f.report.license] as const;
        html = f.han
          ? f.han.render(html, usage.assets, f.report.license)
          : f.linked
            ? f.linked.render(html, ...args)
            : planPage(html, f.options.variable).render(...args);
        return { variable: f.options.variable, usage, expected };
      });
      await writeFile(resolveArticle(site, article.url), html);
      const entry: ReportEntry = {
        ...article,
        sourceHash: hash(candidate.html),
        outputHash: hash(html),
        ...records[0].usage,
        ...(additional.length
          ? {
              additionalFonts: Object.fromEntries(
                records.slice(1).map((r) => [r.variable, r.usage]),
              ),
            }
          : {}),
      };
      return { entry, expected: records.map((r) => r.expected) };
    });
    elapsed("rewrite");
    progress("Validating preload, requests and layout before replacing the preview");
    const preview = await serve(site);
    try {
      await parallel(outputs, jobs, async ({ entry, expected }, i) => {
        const { profile, key } = candidates[i];
        const proof = hash(JSON.stringify([key, entry.outputHash, profile.widths, expected]));
        const file = path.join(cache, "verified", proof + ".json");
        function record(requests: string[]) {
          const uses = [entry, ...additional.map((f) => entry.additionalFonts![f.report.variable])];
          uses.forEach((usage, i) => recordUsage(usage, expected[i], requests, entry.url));
          const invalid = requests.filter(
            (u) =>
              fontUrls.has(u) ||
              (u.startsWith(assetRoot) &&
                u.endsWith(".woff2") &&
                !uses.some((s) => s.loaded.includes(u))),
          );
          if (invalid.length)
            throw Error(
              "Unexpected font requests on " + decodeURI(entry.url) + " " + JSON.stringify(invalid),
            );
        }
        const prior = await cached<string[]>(file, proof);
        if (Array.isArray(prior)) {
          record(prior);
          return;
        }
        checked++;
        const view = await observe(browser, preview.origin, entry.url, config);
        record(view.requested);
        for (const [idx, f] of profile.widths.entries()) {
          if (!sameLayout(f, view.widths[idx]))
            throw Error(
              "Layout mismatch on " +
                decodeURI(entry.url) +
                " at " +
                f.width +
                "px: " +
                JSON.stringify([f, view.widths[idx]]),
            );
        }
        await save(file, proof, view.requested);
      });
    } finally {
      preview.close();
    }
    elapsed("validate");
    const result = primary.result;
    const report: Report = {
      format: "geulzip/v2",
      configurationHash: configurationHash(config),
      ...primary.report,
      css: "inline",
      versions: { chromium: browser.version(), ...result.versions, engine: result.engine },
      ...(additional.length ? { additionalFonts: additional.map((f) => f.report) } : {}),
      articles: outputs.map((v) => v.entry),
      cache: {
        scanHits: articles.length - scans,
        reused: families.reduce((n, f) => n + f.result.hits, 0),
        generated: families.reduce((n, f) => n + f.result.generated, 0),
        checked,
      },
      timesMs,
    };
    progress("Auditing final glyphs, outlines and shaping with Rust and HarfBuzz");
    await inspectFonts(site, report, jobs);
    elapsed("audit");
    timesMs.total = Math.round(performance.now() - start);
    await writeFile(path.join(dir, "geulzip.json"), JSON.stringify(report, null, 2) + "\n");
    return report;
  } finally {
    await browser.close();
  }
}

export async function build(
  options: Config,
  progress: (line: string) => void = () => {},
): Promise<Report> {
  const config = normalize(options);
  const info = await workerInfo();
  progress("Rust " + info.versions.worker + " · static HarfBuzz " + info.versions.harfbuzz);
  return stage(config, (dir, files) => compileSite(dir, files, config, progress));
}
