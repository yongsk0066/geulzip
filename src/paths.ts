import { createHash } from "node:crypto";
import { existsSync, realpathSync, lstatSync } from "node:fs";
import { lstat, readdir, readFile, mkdir, rename, writeFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type {
  Config,
  FontOptions,
  FontReport,
  FontSettings,
  FontUsage,
  Report,
  Settings,
} from "./types.js";

export const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
/** Paths, worker count and cache location may differ in another checkout. */
function policy(s: FontSettings) {
  const { mode, weights = [400, 500, 600], minPercent = 35, maxRatio = 2 } = s.strategy;
  return {
    variable: s.variable,
    linked: s.linked,
    hanFallback: s.hanFallback && {
      url: s.hanFallback.url,
      locale: s.hanFallback.locale,
      family: s.hanFallback.family,
    },
    features: s.features,
    strategy: { mode, weights: [...new Set(weights)].sort((a, b) => a - b), minPercent, maxRatio },
    rules: s.rules.map(({ selector, weights, value }) => ({ selector, weights, value })),
  };
}
export function configurationHash(s: Settings) {
  return hash(
    JSON.stringify({
      articles: s.articles,
      widths: s.widths,
      contentSelector: s.contentSelector,
      fonts: [s, ...s.additionalFonts].map(policy),
    }),
  );
}

export const assetRoot = "/_astro/geulzip/";
export const resolveAsset = (root: string, url: string) => path.join(root, ...segments(url));
export const resolveArticle = (root: string, url: string) =>
  url.endsWith(".html")
    ? resolveAsset(root, url)
    : path.join(resolveAsset(root, url), "index.html");

function segments(url: string) {
  if (!url.startsWith("/") || url.startsWith("//") || /[\\?#\0]/.test(url))
    throw Error("Invalid local URL: " + url);
  const clean = url.endsWith("/") ? url.slice(0, -1) : url;
  if (!clean) return [];
  return clean
    .substring(1)
    .split("/")
    .map((raw) => {
      const piece = decodeURIComponent(raw);
      if (!piece || piece === "." || piece === ".." || /[\/\\\0]/.test(piece))
        throw Error("Unsafe local URL: " + url);
      return piece;
    });
}

function concrete(dir: string): string {
  const absolute = path.resolve(dir);
  if (existsSync(absolute)) {
    if (lstatSync(absolute).isSymbolicLink())
      throw Error("Do not use a symlink as a build directory: " + dir);
    return realpathSync(absolute);
  }
  const parent = path.dirname(absolute);
  if (parent === absolute) throw Error("Cannot resolve " + dir);
  return path.join(concrete(parent), path.basename(absolute));
}

function fontSettings(c: FontOptions): FontSettings {
  if (!c || typeof c.license !== "string" || !c.license.trim())
    throw Error("Supply a font license path");
  if (!/^--[A-Za-z0-9_-]+$/.test(c.variable)) throw Error("Invalid CSS variable");
  const features = c.features ?? "all",
    strategy = c.strategy ?? { mode: "page" };
  if (!["all", "text"].includes(features)) throw Error("Unknown OpenType feature policy");
  if (
    !["page", "ui", "site", "locale"].includes(strategy.mode) ||
    (strategy.minPercent !== undefined &&
      (!Number.isInteger(strategy.minPercent) ||
        strategy.minPercent < 1 ||
        strategy.minPercent > 100)) ||
    (strategy.maxRatio !== undefined &&
      (!Number.isFinite(strategy.maxRatio) || strategy.maxRatio < 1 || strategy.maxRatio > 4)) ||
    (strategy.weights !== undefined &&
      (!Array.isArray(strategy.weights) ||
        strategy.weights.some((w) => !Number.isInteger(w) || w % 100 || w < 100 || w > 900)))
  )
    throw Error("Invalid font strategy");
  const rules = c.rules ?? [];
  for (const rule of rules) {
    if (
      !rule.selector ||
      !Array.isArray(rule.weights) ||
      !rule.weights.length ||
      rule.weights.some((w) => !Number.isInteger(w) || w < 1 || w > 1000)
    )
      throw Error("Invalid text rule");
    if (
      rule.value &&
      !(
        "attribute" in rule.value ||
        "literal" in rule.value ||
        ("visibleText" in rule.value && rule.value.visibleText === true)
      )
    )
      throw Error("Invalid text source");
  }
  const link = c.linked;
  if (
    link !== undefined &&
    (!link ||
      typeof link.family !== "string" ||
      typeof link.url !== "string" ||
      !/^\/(?!\/)[a-zA-Z0-9_./-]+\.css$/.test(link.url) ||
      !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(link.family) ||
      !["normal", "italic"].includes(link.style ?? "normal") ||
      (link.selector !== undefined && (typeof link.selector !== "string" || !link.selector.trim())))
  )
    throw Error("Expected a static family from a local stylesheet");
  const linked = link && {
    url: link.url,
    family: link.family,
    style: link.style ?? ("normal" as const),
    selector: link.selector,
  };
  if (linked) segments(linked.url);
  const han = c.hanFallback;
  if (
    han !== undefined &&
    (!han ||
      linked ||
      rules.length ||
      !/^[a-zA-Z][a-zA-Z0-9 _-]*$/.test(han.family ?? "") ||
      !/^[a-z]{2,3}(?:-[a-zA-Z0-9]+)*$/.test(han.locale ?? "") ||
      !/^\/(?!\/)[a-zA-Z0-9_./-]+\.css$/.test(han.url ?? "") ||
      typeof han.source !== "string" ||
      !han.source.trim())
  )
    throw Error("Expected a sharded Han fallback stylesheet, locale and master");
  if (han) segments(han.url);
  return {
    hanFallback: han && { ...han, source: path.resolve(han.source) },
    variable: c.variable,
    linked,
    license: path.resolve(c.license),
    features,
    strategy,
    rules,
  };
}

export function normalize(c: Config): Settings {
  for (const value of [c.input, c.output, c.cache, c.license]) {
    if (typeof value !== "string" || !value.trim())
      throw Error("input, output, cache and license paths are required");
  }
  const [input, output, cache] = [c.input, c.output, c.cache].map(concrete);
  if (!lstatSync(input).isDirectory()) throw Error("Expected an Astro build directory");
  for (const a of [input, output, cache]) {
    if (
      [input, output, cache].filter((b) => a === b || b.startsWith(a + path.sep)).length !== 1 ||
      path.dirname(a) === a
    )
      throw Error("Build directories must be disjoint");
  }
  if (!c.articles?.length) throw Error("No articles selected");
  const visited = new Set<string>();
  const articles = c.articles.map((item) => {
    if (typeof item.url !== "string" || !(item.url.endsWith("/") || item.url.endsWith(".html")))
      throw Error("Expected a page URL ending with / or .html");
    const pieces = segments(item.url);
    const suffix = pieces.length && item.url.endsWith("/") ? "/" : "";
    const url = "/" + pieces.join("/") + suffix;
    const id = resolveArticle(input, url).normalize("NFC").toLowerCase();
    if (visited.has(id)) throw Error("Duplicate article " + url);
    visited.add(id);
    return {
      url: "/" + pieces.map((p) => encodeURIComponent(p)).join("/") + suffix,
      ...(item.kind ? { kind: item.kind } : {}),
      ...(item.contentSelector ? { contentSelector: item.contentSelector } : {}),
      ...(item.locale === undefined ? {} : { locale: item.locale }),
      ...(item.verificationClock === "virtual" ? { verificationClock: "virtual" as const } : {}),
    };
  });
  const widths = [...new Set(c.widths ?? [390, 1440])];
  if (!widths.length || widths.some((w) => !Number.isInteger(w) || w < 240 || w > 5000))
    throw Error("Invalid viewport width");
  const jobs = c.jobs ?? 4;
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) throw Error("jobs must be 1–8");
  if (c.additionalFonts !== undefined && !Array.isArray(c.additionalFonts))
    throw Error("additionalFonts must be an array");
  if (c.linked || c.hanFallback) throw Error("The primary family must be an Astro Font");
  const [primary, ...additionalFonts] = [c, ...(c.additionalFonts ?? [])].map(fontSettings);
  if (
    new Set([primary, ...additionalFonts].map((f) => f.variable)).size !==
    additionalFonts.length + 1
  )
    throw Error("Duplicate font variable");
  return {
    ...c,
    ...primary,
    additionalFonts,
    input,
    output,
    cache,
    articles,
    widths,
    jobs,
    contentSelector: c.contentSelector ?? "article",
  };
}

/** The staging copy and the temporary server must not follow symlinks. */
export async function tree(root: string, relative = ""): Promise<string[]> {
  const items = await readdir(path.join(root, relative), { withFileTypes: true });
  const files: string[] = [];
  for (const e of items) {
    const name = path.join(relative, e.name);
    if (e.isDirectory()) files.push(...(await tree(root, name)));
    else if (e.isFile()) files.push(name);
    else throw Error("Unsupported entry in static site: " + name);
  }
  return files.sort();
}

export async function atomic(file: string, data: string | Buffer) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, data, { flag: "wx" });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function readReportFile(root: string, managedOnly = false): Promise<Report> {
  const filename = path.join(root, "geulzip.json");
  if (!(await lstat(filename)).isFile()) throw Error("Missing build report");
  const report = JSON.parse(await readFile(filename, "utf8"));
  if (!Array.isArray(report?.articles) || !report.articles.length)
    throw Error("Unrecognized build report");
  // A previous preview can be replaced atomically, never certified as Rust output.
  if (managedOnly && ["geulzip/v1", "geulzip/v2"].includes(report.format)) return report;
  const fonts = report.additionalFonts ?? [];
  const valid = (use: FontUsage | undefined) =>
    use?.requested &&
    use.runs &&
    use.assets &&
    Object.values(use.assets).every((parts) => Array.isArray(parts) && parts.length > 0);
  if (
    !Array.isArray(fonts) ||
    !fonts.every(
      (font: FontReport) =>
        font &&
        typeof font.variable === "string" &&
        font.family &&
        font.license &&
        font.original &&
        font.planning,
    ) ||
    new Set([report.variable, ...fonts.map((f: FontReport) => f.variable)]).size !==
      1 + fonts.length ||
    report.format !== "geulzip/v2" ||
    report.versions?.backend !== "rust" ||
    report.versions.harfbuzzLink !== "static" ||
    !report.articles.every(
      (row: Report["articles"][number]) =>
        valid(row) &&
        Object.keys(row.additionalFonts ?? {}).length === fonts.length &&
        fonts.every((font: FontReport) => valid(row.additionalFonts?.[font.variable])),
    )
  )
    throw Error("Expected a Geulzip Rust v2 report. Rebuild the fonts first.");
  return report;
}

export async function parallel<T, U>(
  items: T[],
  limit: number,
  work: (x: T, i: number) => Promise<U>,
): Promise<U[]> {
  const out: U[] = new Array(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(items.length, limit) }, async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await work(items[i], i);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  const results = await Promise.allSettled(workers);
  for (const r of results) if (r.status === "rejected") throw r.reason;
  return out;
}
