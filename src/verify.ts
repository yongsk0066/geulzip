import path from "node:path";
import { inspectFonts } from "./audit.js";
import { readFile } from "node:fs/promises";
import { chromium, firefox, webkit, type Browser } from "playwright";
import {
  layout,
  openPage,
  ready,
  rejectedFonts,
  sameLayout,
  settled,
  trackFonts,
} from "./browser.js";
import {
  assetRoot,
  atomic,
  configurationHash,
  hash,
  normalize,
  parallel,
  readReportFile,
  resolveAsset,
  resolveArticle,
  tree,
} from "./paths.js";
import { serve } from "./server.js";
import type { Config, FontReport, FontUsage, Report, ReportEntry, Settings } from "./types.js";

export type VerificationOptions = {
  engine?: "chromium" | "webkit" | "firefox";
  /** Optional canonical article URLs to exercise in this engine. */
  urls?: string[];
};

async function auditFiles(settings: Settings, report: Report, site: string) {
  if (
    report.configurationHash !== configurationHash(settings) ||
    report.variable !== settings.variable ||
    settings.additionalFonts.length !== (report.additionalFonts?.length ?? 0) ||
    report.articles.length !== settings.articles.length ||
    report.planning.strategy !== settings.strategy.mode ||
    report.planning.features !== settings.features
  )
    throw Error("Stale Geulzip report. Rebuild the fonts.");
  const pages = new Map<string, ReportEntry>();
  for (const [i, row] of report.articles.entries()) {
    if (
      row.url !== settings.articles[i].url ||
      row.contentSelector !== settings.articles[i].contentSelector ||
      row.locale !== settings.articles[i].locale ||
      row.kind !== settings.articles[i].kind
    )
      throw Error("Article list has changed");
    pages.set(path.relative(settings.input, resolveArticle(settings.input, row.url)), row);
  }
  const originals = await tree(settings.input);
  const outputs = new Set(await tree(site));
  // Read files one by one. Keep memory bounded even on photo-heavy sites.
  for (const file of originals) {
    if (!outputs.delete(file)) throw Error("Missing file: " + file);
    const a = await readFile(path.join(settings.input, file));
    const b = await readFile(path.join(site, file));
    const row = pages.get(file);
    if (!row) {
      if (!a.equals(b)) throw Error("Unrelated file changed: " + file);
      continue;
    }
    if (hash(a) !== row.sourceHash || hash(b) !== row.outputHash)
      throw Error("Stale article: " + file);
    const before = a.indexOf("</head>"),
      after = b.indexOf("</head>");
    if (before < 0 || after < 0 || !a.subarray(before).equals(b.subarray(after)))
      throw Error("Article markup changed: " + file);
    pages.delete(file);
  }
  if (pages.size) throw Error("Missing original article");
  const assets = new Map<string, string>();

  const families = [report, ...(report.additionalFonts ?? [])];
  for (const [i, family] of families.entries()) {
    const options = i === 0 ? settings : settings.additionalFonts[i - 1];
    if (
      family.variable !== options.variable ||
      family.planning.strategy !== options.strategy.mode ||
      family.planning.features !== options.features
    )
      throw Error("Unexpected font family configuration");
    for (const doc of report.articles) {
      const usage = fontUse(doc, report, family);
      for (const s of Object.values(usage.assets).flat()) assets.set(s.url, s.sha256);
    }
    if (!!family.hanSheet !== !!options.hanFallback) throw Error("Unexpected sharded family");
    if (family.hanSheet) {
      const sheet = family.hanSheet;
      if (
        sheet.source !== options.hanFallback!.url ||
        sheet.url !== assetRoot + sheet.sha256 + ".css"
      )
        throw Error("Unexpected fallback stylesheet");
      assets.set(sheet.url, sheet.sha256);
    }
    for (const source of Object.values(family.original)) {
      const data = await readFile(
        options.hanFallback?.source ?? resolveAsset(settings.input, source.url),
      );
      if (options.hanFallback) {
        if (source.url !== assetRoot + source.sha256 + ".woff2" || source.axis !== "wght")
          throw Error("Unexpected fallback master");
        assets.set(source.url, source.sha256);
      }
      if (hash(data) !== source.sha256 || data.length !== source.bytes)
        throw Error("Stale source font " + source.url);
    }
    const license = await readFile(options.license);
    if (family.license !== assetRoot + "license-" + hash(license) + ".txt")
      throw Error("Changed license");
    assets.set(family.license, hash(license));
  }
  if (report.css !== "inline") throw Error("Unexpected stylesheet mode");
  for (const [url, digest] of assets) {
    if (
      !url.startsWith(assetRoot) ||
      !outputs.delete(url.slice(1).split("/").join(path.sep)) ||
      hash(await readFile(resolveAsset(site, url))) !== digest
    )
      throw Error("Missing or changed font asset " + url);
  }
  if (outputs.size) throw Error("Unexpected generated file: " + [...outputs][0]);
  return {
    sourceFiles: originals.length,
    unchanged: originals.length - report.articles.length,
    added: assets.size,
  };
}

function fontUse(row: ReportEntry, report: Report, family: FontReport): FontUsage {
  const usage = family === report ? row : row.additionalFonts?.[family.variable];
  if (!usage) throw Error("Missing " + family.variable + " at " + row.url);
  return usage;
}

async function visit(
  browser: Browser,
  origin: string,
  row: ReportEntry,
  width: number,
  content: string,
  report: Report,
  reference: boolean,
) {
  const page = await openPage(browser, width);
  const traffic = trackFonts(page);
  const scriptErrors: string[] = [];
  let resizeNotifications = 0;
  page.on("pageerror", (e) => {
    // A browser delivery notification can occur in either capture when a
    // ResizeObserver changes layout. Count it separately from script exceptions.
    if (!e.name && e.message === "ResizeObserver loop completed with undelivered notifications.") {
      resizeNotifications++;
      return;
    }
    const message = e.message
      .replaceAll(origin, "<local>")
      .replace(/blob:<local>\/[0-9a-f-]+/g, "blob:<worker>");
    scriptErrors.push(e.name + ": " + message.slice(0, 240));
  });
  try {
    if (row.verificationClock === "virtual") await page.clock.install();
    await ready(page, origin + row.url);
    if (row.verificationClock === "virtual") {
      // Wait for all eager islands before stepping animation frames.
      // Leave below-the-fold and conditional islands on their normal triggers.
      await page.waitForFunction(
        () => !document.querySelector('astro-island[ssr]:is([client="load"],[client="only"])'),
        null,
        { timeout: 10000 },
      );
      await page.clock.runFor(180);
      await settled(page);
    }
    await page.evaluate(async (selector) => {
      // A different font load order can move an unsized gallery across
      // the lazy-load threshold. Resolve its dimensions on both sides.
      const pending = [...document.images].filter((image) => {
        if (
          image.loading === "lazy" &&
          !image.matches("[width][height]") &&
          document.querySelector(selector)?.contains(image)
        ) {
          image.loading = "eager";
          return true;
        }
        return image.complete && image.naturalWidth > 0;
      });
      await Promise.allSettled(pending.map((image) => image.decode()));
    }, content);
    let frame = await layout(page, content, row.verificationClock === "virtual");
    const settling = [frame.digest];
    if (row.verificationClock === "virtual") {
      // React effects can replace a placeholder after Astro removes [ssr].
      // Establish stability on each page independently, before comparing them.
      let consecutive = 1;
      while (consecutive < 3 && settling.length < 8) {
        const next = await layout(page, content, true);
        settling.push(next.digest);
        consecutive = sameLayout(frame, next) ? consecutive + 1 : 1;
        frame = next;
      }
      if (consecutive < 3)
        throw Error("Unstable animation layout at " + row.url + " " + width + "px");
    }
    await settled(page);
    const families: FontReport[] = [report, ...(report.additionalFonts ?? [])];
    function trafficFor(family: FontReport) {
      const sources = Object.entries(family.original);
      const local = Object.entries(fontUse(row, report, family).assets).flatMap(([w, parts]) =>
        parts.map((f) => [w, f] as const),
      );
      const original = sources.filter(([, s]) => traffic.requests.has(s.url));
      const compiled = local.filter(([, s]) => traffic.requests.has(s.url));
      // Compare the same family on both sides, including any remaining
      // requests for shards that also supply non-Han characters.
      const shards = local.length
        ? (family.hanSheet?.shards.filter((s) => traffic.requests.has(s.url)) ?? [])
        : [];
      return {
        original: reference && shards.length ? ["100"] : original.map(([w]) => w),
        ...(shards.length ? { shards: shards.map((s) => s.url) } : {}),
        compiled: [...new Set(compiled.map(([w]) => w))],
        files: compiled.map(([, s]) => s.url),
        bytes:
          [...original, ...compiled].reduce((n, [, f]) => n + f.bytes, 0) +
          shards.reduce((n, s) => n + s.bytes, 0),
      };
    }
    const sources = families.flatMap((f) => Object.entries(f.original));
    const errors = [...traffic.errors].filter(
      (x) => x.startsWith(assetRoot) || sources.some(([, s]) => s.url === x),
    );
    const failedFamilies = await rejectedFonts(page);
    const relevant = (family: string) =>
      family.includes("Geulzip-") ||
      families.some((f) => family.replace(/^['"]|['"]$/g, "") === f.family);
    const rejected = failedFamilies.filter(relevant).length;
    const otherFonts = failedFamilies.filter((f) => !relevant(f));
    return {
      frame,
      ...(settling.length > 1 ? { settling } : {}),
      ...trafficFor(report),
      ...(report.additionalFonts
        ? {
            additionalFonts: Object.fromEntries(
              report.additionalFonts.map((f) => [f.variable, trafficFor(f)]),
            ),
          }
        : {}),
      errors,
      rejected,
      otherFonts,
      resizeNotifications,
      scriptErrors: scriptErrors.sort(),
    };
  } finally {
    await page.context().close();
  }
}

/** Verify the real output from disk in a fresh browser, independently of build caches. */
export async function verify(
  options: Config,
  checks: VerificationOptions = {},
  progress: (s: string) => void = () => {},
) {
  const settings = normalize(options);
  const engine = checks.engine ?? "chromium";
  const report: Report = await readReportFile(settings.output);
  const site = path.join(settings.output, "site");
  const integrity = await auditFiles(settings, report, site);
  const { totals, byLocale, additionalFonts } = await inspectFonts(site, report, settings.jobs);
  const urls = checks.urls?.map((q) => decodeURI(q));
  const rows = report.articles.filter((r) => !urls || urls.includes(decodeURI(r.url)));
  if (!rows.length || (urls && rows.length !== urls.length))
    throw Error("Unknown or empty article selection");
  const browser = await { chromium, webkit, firefox }[engine].launch();
  const original = await serve(settings.input, true);
  const candidate = await serve(site, true);
  let done = 0;
  try {
    const results = await parallel(
      rows,
      engine === "chromium" ? Math.min(2, settings.jobs) : 1,
      async (row) => {
        const frames = [];
        for (const width of settings.widths) {
          async function compare() {
            const [ref, target] = await Promise.all(
              [original, candidate].map((s) =>
                visit(
                  browser,
                  s.origin,
                  row,
                  width,
                  row.contentSelector ?? settings.contentSelector,
                  report,
                  s === original,
                ),
              ),
            );
            const issues: string[] = [];
            if (!sameLayout(ref.frame, target.frame)) issues.push("layout");
            if (target.original.length) issues.push("original reloaded");
            if (ref.errors.length || target.errors.length || ref.rejected || target.rejected)
              issues.push("font error");
            if (!target.compiled.length || target.bytes >= ref.bytes) issues.push("no savings");
            const initial = (weights: string[]) =>
              weights.filter((w) => !row.reserveWeights.includes(w)).join();
            if (initial(ref.original) !== initial(target.compiled)) issues.push("weight mismatch");
            for (const family of report.additionalFonts ?? []) {
              const usage = fontUse(row, report, family);
              const a = ref.additionalFonts![family.variable],
                b = target.additionalFonts![family.variable];
              const active = (weights: string[]) =>
                weights.filter((w) => !usage.reserveWeights.includes(w)).join();
              if (b.original.length) issues.push(family.variable + " original reloaded");
              if (active(a.original) !== active(b.compiled))
                issues.push(family.variable + " weight mismatch");
              if (a.bytes && b.bytes >= a.bytes) issues.push(family.variable + " no savings");
            }
            if (ref.otherFonts.join() !== target.otherFonts.join())
              issues.push("unrelated font error change");
            if (ref.scriptErrors.join() !== target.scriptErrors.join())
              issues.push("script error change");
            return { ref, target, issues };
          }
          const { ref, target, issues } = await compare();
          const notifications = [[ref.resizeNotifications, target.resizeNotifications]];
          if (ref.resizeNotifications !== target.resizeNotifications) {
            // Keep every original result, including all errors. Distinguish an
            // intermittent notification from a repeatable one-sided change.
            for (let i = 0; i < 2; i++) {
              const sample = await compare();
              notifications.push([
                sample.ref.resizeNotifications,
                sample.target.resizeNotifications,
              ]);
              issues.push(...sample.issues);
            }
            if (notifications.every(([a, b]) => a !== b))
              issues.push("repeated ResizeObserver change");
          }
          frames.push({ width, ref, target, notifications, issues: [...new Set(issues)] });
        }
        done++;
        if (done % 10 === 0 || done === rows.length)
          progress(engine + " " + done + "/" + rows.length);
        return {
          url: row.url,
          locale: row.locale,
          verificationClock: row.verificationClock,
          frames,
        };
      },
    );
    const frames = results.flatMap((r) => r.frames);
    const failures = results.flatMap((r) =>
      r.frames
        .filter((f) => f.issues.length)
        .map((f) => ({ url: r.url, width: f.width, issues: f.issues })),
    );
    const data = {
      engine,
      articleHash: hash(JSON.stringify(report.articles)),
      version: browser.version(),
      versions: report.versions,
      fontAudit: {
        totals,
        byLocale,
        additionalFonts: additionalFonts?.map(({ variable, totals, byLocale }) => ({
          variable,
          totals,
          byLocale,
        })),
      },
      integrity,
      articles: rows.length,
      views: frames.length,
      elements: frames.reduce((n, r) => n + r.target.frame.elements, 0),
      reserveLoads: results.flatMap((r, i) =>
        r.frames.flatMap((f) =>
          f.target.compiled
            .filter((w) => rows[i].reserveWeights.includes(w))
            .map((weight) => ({ url: r.url, width: f.width, weight })),
        ),
      ),
      resizeDifferences: results.flatMap((r) =>
        r.frames
          .filter((f) => f.notifications.length > 1)
          .map((f) => ({ url: r.url, width: f.width, counts: f.notifications })),
      ),
      existingOtherFontErrors: frames.filter((f) => f.ref.otherFonts.length).length,
      existingScriptErrors: frames.filter((f) => f.ref.scriptErrors.length).length,
      failures,
      results,
    };
    const dest = path.join(
      settings.cache,
      "verification-" + engine + (urls ? "-sample" : "") + ".json",
    );
    await atomic(dest, JSON.stringify(data, null, 2) + "\n");
    if (failures.length)
      throw Error(
        failures.length +
          " differing frames, see " +
          dest +
          " " +
          JSON.stringify(failures.slice(0, 3)),
      );
    return data;
  } finally {
    original.close();
    candidate.close();
    await browser.close();
  }
}
