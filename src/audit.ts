import path from "node:path";
import { lstat } from "node:fs/promises";
import { invoke } from "./engine.js";
import { assetRoot, hash, readReportFile, resolveAsset, tree } from "./paths.js";
import type { ByWeight, FontReport, Report } from "./types.js";

type WeightAudit = {
  sha256: string;
  weight: string;
  requested: number;
  mappings: number;
  shapingCases: number;
  decomposed: number;
  mixed: number;
  missing: number;
};
type ArticleAudit = {
  url: string;
  locale: string;
  weights: WeightAudit[];
  outsideSource: ByWeight<string>;
  controls: ByWeight<string>;
  runCases: number;
  crossPart: number;
  supported: number;
};
type Inspection = {
  engine: string;
  articles: ArticleAudit[];
  variable?: { weights: number[]; shards: number; glyphs: number; comparisons: number };
};

function summarize(articles: ArticleAudit[]) {
  const uses = articles.flatMap((row) => row.weights);
  const unique = [...new Map(uses.map((w) => [w.sha256, w])).values()];
  const total = (entries: WeightAudit[], key: Exclude<keyof WeightAudit, "sha256" | "weight">) =>
    entries.reduce((n, item) => n + item[key], 0);
  const outside = articles.flatMap((r) => Object.values(r.outsideSource)).join("");
  const controls = articles.flatMap((r) => Object.values(r.controls)).join("");
  return {
    articles: articles.length,
    uses: uses.length,
    supported: articles.reduce((n, r) => n + r.supported, 0),
    runCases: articles.reduce((n, r) => n + r.runCases, 0),
    crossPart: articles.reduce((n, r) => n + r.crossPart, 0),
    fonts: unique.length,
    requested: total(unique, "requested"),
    mappings: total(unique, "mappings"),
    requestedUses: total(uses, "requested"),
    missing: total(uses, "missing"),
    outsideSource: new Set(outside).size,
    controlCharacters: new Set(controls).size,
    shapingCases: total(uses, "shapingCases"),
    decomposed: total(uses, "decomposed"),
    mixed: total(uses, "mixed"),
    uniqueFontShapingCases: total(unique, "shapingCases"),
  };
}

async function inspectFamily(site: string, report: Report, family: FontReport, jobs: number) {
  const fonts = Object.fromEntries(
    Object.entries(family.original).map(([w, f]) => [w, { ...f, path: resolveAsset(site, f.url) }]),
  );
  const articles = report.articles.flatMap((row) => {
    const usage = family === report ? row : row.additionalFonts?.[family.variable];
    if (!usage) throw Error("Missing " + family.variable + " at " + row.url);
    // A companion can be absent from a page. Never skip a weight that
    // supplied text, a request, or an asset, even if its report was edited.
    if (
      family !== report &&
      !Object.keys(usage.requested).length &&
      !Object.keys(usage.assets).length &&
      !Object.keys(usage.runs).length &&
      !Object.keys(usage.chrome).length &&
      !usage.loaded.length &&
      !usage.reserveWeights.length &&
      usage.originalBytes === 0 &&
      usage.compiledBytes === 0
    )
      return [];
    const assets = Object.fromEntries(
      Object.entries(usage.assets).map(([w, parts]) => [
        w,
        parts.map((f) => {
          if (!/^[a-f0-9]{64}$/.test(f.sha256) || f.url !== assetRoot + f.sha256 + ".woff2")
            throw Error("Invalid font URL at " + row.url);
          return { ...f, path: resolveAsset(site, f.url) };
        }),
      ]),
    );
    return {
      url: row.url,
      locale: row.locale,
      kind: row.kind,
      requested: usage.requested,
      runs: usage.runs,
      assets,
    };
  });
  if (!articles.length && family !== report && family.planning.candidateCount === 0) {
    return {
      variable: family.variable,
      totals: summarize([]),
      byLocale: {} as Record<string, ReturnType<typeof summarize>>,
      otherPages: summarize([]),
      articles: [] as ArticleAudit[],
    };
  }
  const raw = await invoke<Inspection>({
    mode: "audit",
    shards: family.hanSheet?.shards.map((f) => ({ ...f, path: resolveAsset(site, f.url) })),
    jobs,
    engine: report.versions.engine,
    fonts,
    articles,
  });
  if (
    raw.engine !== report.versions.engine ||
    !!family.hanSheet !== !!raw.variable ||
    raw.articles.length !== articles.length ||
    raw.articles.some(
      (item, i) =>
        item.url !== articles[i].url ||
        item.weights.length !== Object.values(articles[i].assets).flat().length,
    )
  )
    throw Error("Incomplete Rust font audit");
  const byLocale = Object.fromEntries(
    [...new Set(raw.articles.map((r) => r.locale))].map((locale) => [
      locale,
      summarize(raw.articles.filter((r, i) => r.locale === locale && articles[i].kind !== "page")),
    ]),
  );
  const totals = summarize(raw.articles);
  if (totals.missing || !totals.fonts) throw Error("Missing glyphs in output");
  return {
    variable: family.variable,
    totals,
    byLocale,
    otherPages: summarize(raw.articles.filter((_, i) => articles[i].kind === "page")),
    articles: raw.articles,
    ...(raw.variable ? { variableSource: raw.variable } : {}),
  };
}

export async function inspectFonts(site: string, report: Report, jobs = 4) {
  const primary = await inspectFamily(site, report, report, jobs);
  const additionalFonts = [];
  for (const family of report.additionalFonts ?? []) {
    additionalFonts.push(await inspectFamily(site, report, family, jobs));
  }
  return {
    articleHash: hash(JSON.stringify(report.articles)),
    versions: report.versions,
    ...primary,
    ...(additionalFonts.length ? { additionalFonts } : {}),
  };
}

/** Check all requested code points and every actual mapping in the output, independently of caches. */
export async function audit(output: string) {
  const root = path.resolve(output);
  const site = path.join(root, "site");
  if (!(await lstat(root)).isDirectory() || !(await lstat(site)).isDirectory())
    throw Error("Expected a local Geulzip output directory");
  const report = await readReportFile(root);
  await tree(site);
  return inspectFonts(site, report);
}
