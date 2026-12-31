import { readFile, writeFile } from "node:fs/promises";
import postcss from "postcss";
import { declaration, unquote } from "./astro.js";
import { invoke } from "./engine.js";
import { assetRoot, hash, resolveAsset } from "./paths.js";
import type {
  Asset,
  ByWeight,
  FontProfile,
  HanFallback,
  HanSheet,
  Result,
  Source,
} from "./types.js";

const han = /\p{Script=Han}/u;
const unique = (values: Iterable<string>) =>
  [...new Set(values)].sort((a, b) => a.codePointAt(0)! - b.codePointAt(0)!).join("");

// Do not select all text on a Japanese page. A fallback owns only the
// ideographs that its primary at this specific weight cannot supply.
export function ideographs(
  profile: FontProfile,
  page: Result["pages"][number],
  coverage: ReadonlySet<number>,
): FontProfile {
  const requested = new Set<string>(),
    runs: string[] = [],
    ui = new Set<string>();
  for (const [w, text] of Object.entries(profile.by)) {
    const present = new Set(page[w]?.map((p) => p.text).join("") ?? "");
    // A Han character outside the original CSS ranges belongs to a later
    // fallback. It must also break the shaping run on either side.
    const selected = (c: string) =>
      han.test(c) && !present.has(c) && coverage.has(c.codePointAt(0)!);
    for (const c of text) if (selected(c)) requested.add(c);
    for (const c of profile.chrome[w] ?? "") if (selected(c)) ui.add(c);
    for (const s of profile.runs[w] ?? []) {
      // Preserve every original boundary between different typefaces.
      let fragment = "";
      for (const c of s) {
        if (selected(c)) fragment += c;
        else if (fragment) {
          runs.push(fragment);
          fragment = "";
        }
      }
      if (fragment) runs.push(fragment);
    }
  }
  return requested.size
    ? {
        by: { 100: unique(requested) },
        runs: { 100: runs },
        computed: ["100"],
        chrome: { 100: unique(ui) },
      }
    : { by: {}, runs: {}, computed: [], chrome: {} };
}

function expand(spec: string) {
  const result = new Set<number>();
  for (const segment of spec.split(",")) {
    const match = /^U\+([0-9a-f]{1,6})(?:-([0-9a-f]{1,6}))?$/i.exec(segment.trim());
    if (!match) throw Error("Unsupported sharded unicode-range");
    const min = parseInt(match[1], 16),
      max = parseInt(match[2] ?? match[1], 16);
    if (max > 0x10ffff || max < min || max - min > 65535)
      throw Error("Invalid sharded unicode-range");
    for (let x = min; x <= max; x++) result.add(x);
  }
  return [...result].sort((a, b) => a - b);
}
function range(points: number[]) {
  const hex = (x: number) => x.toString(16).toUpperCase();
  const parts: string[] = [];
  for (let i = 0; i < points.length; i++) {
    const start = points[i];
    while (points[i + 1] === points[i] + 1) i++;
    parts.push("U+" + hex(start) + (points[i] !== start ? "-" + hex(points[i]) : ""));
  }
  return parts.join(",");
}

export async function hanPlan(site: string, input: HanFallback) {
  const { family, url, source } = input;
  const master = await readFile(source);
  const masterURL = assetRoot + hash(master) + ".woff2";
  await writeFile(resolveAsset(site, masterURL), master);
  const original = await readFile(resolveAsset(site, url), "utf8");
  const prefix =
    '@font-face{font-family:"' +
    family +
    '";font-style:normal;font-display:swap;font-weight:100 900;src:';
  const src = (link: string) => "url(" + link + ') format("woff2")';
  const rule = (spec: string, link: string, backup = false) =>
    prefix + src(link) + (backup ? "," + src(masterURL) : "") + ";unicode-range:" + spec + "}";
  const shards: HanSheet["shards"] = [];
  let sheet: HanSheet | undefined;
  const root = postcss.parse(original, { from: url });
  const coverage = new Set<number>();
  const faces = root.nodes.flatMap((node) => {
    if (node.type === "comment") return [];
    if (
      node.type !== "atrule" ||
      node.name !== "font-face" ||
      unquote(declaration(node, "font-family").value) !== family ||
      declaration(node, "font-style").value !== "normal" ||
      declaration(node, "font-weight").value !== "100 900" ||
      declaration(node, "font-display").value !== "swap" ||
      node.nodes?.length !== 6
    )
      throw Error("Expected a dedicated upright wght 100 900 stylesheet");
    const m =
      /^url\(\s*(["']?)(\/(?!\/)[a-zA-Z0-9_./%-]+\.woff2)\1\s*\)\s*format\(\s*(["']?)woff2(?:-variations)?\3\s*\)$/.exec(
        declaration(node, "src").value,
      );
    if (!m) throw Error("Expected a local sharded WOFF2 source");
    const spec = declaration(node, "unicode-range");
    const points = expand(spec.value);
    for (const point of points) coverage.add(point);
    return [{ node, spec, points, url: m[2], file: resolveAsset(site, m[2]) }];
  });

  async function available(repertoire: string, fonts: ByWeight<Source>, jobs: number) {
    // A CSS interval can include characters missing in the underlying font.
    // Intersect both cmaps before choosing runs. The audit checks the final
    // selection against the original files independently.
    const wanted = new Set(repertoire);
    const files = [];
    for (const { points, file } of faces) {
      const text = points
        .map((cp) => String.fromCodePoint(cp))
        .filter((c) => han.test(c) && wanted.has(c))
        .join("");
      if (text) files.push({ text, path: file, sha256: hash(await readFile(file)) });
    }
    const supported = await invoke<string>({ mode: "hanCoverage", fonts, jobs, shards: files });
    return new Set([...supported].map((c) => c.codePointAt(0)!));
  }

  async function prepare(repertoire: string) {
    const needed = new Set([...repertoire].map((c) => c.codePointAt(0)!));
    const assigned = new Set<number>();
    // A single content-addressed copy of the linked sheet serves all active
    // pages. Remove only the selected ideographs, preserving every other range.
    for (const { node, spec, points, file, url } of faces) {
      const here = points.filter((cp) => needed.has(cp));
      if (!here.length) continue;
      for (const cp of here) {
        if (assigned.has(cp)) throw Error("Ambiguous fallback ideograph");
        assigned.add(cp);
      }
      const data = await readFile(file);
      shards.push({
        url,
        sha256: hash(data),
        bytes: data.length,
        text: here.map((cp) => String.fromCodePoint(cp)).join(""),
      });
      const remaining = points.filter((cp) => !needed.has(cp));
      if (remaining.length) spec.value = range(remaining);
      else node.remove();
    }
    if (assigned.size !== needed.size) throw Error("Incomplete sharded fallback coverage");
    const css = root.toString(),
      sha256 = hash(css);
    const target = assetRoot + sha256 + ".css";
    await writeFile(resolveAsset(site, target), css);
    sheet = { source: url, url: target, sha256, shards };
    return sheet;
  }

  function render(html: string, assets: ByWeight<Asset[]>, license: string) {
    const parts = assets[100];
    if (!parts) return html;
    if (!sheet) throw Error("No prepared fallback");
    const originalLink = '<link rel="stylesheet" href="' + url + '">';
    const head = html.slice(0, html.indexOf("</head>"));
    if (
      head.split(originalLink).length !== 2 ||
      head.split('href="' + url + '"').length !== 2 ||
      !head.includes('"' + family + '"')
    )
      throw Error("Expected one plain fallback stylesheet and a family in the font stack");
    const active = new Set(parts.map((p) => p.text).join(""));
    let style = "/* Font notices: " + license + " */";
    for (const part of parts) style += rule(part.unicodeRange, part.url, true);
    // New text from another article should load just its old shard. Never
    // make Firefox speculatively load backups overlapping an active range.
    for (const shard of shards) {
      const rest = [...shard.text].filter((c) => !active.has(c)).map((c) => c.codePointAt(0)!);
      if (rest.length) style += rule(range(rest), shard.url);
    }
    if (style.includes("<")) throw Error("Unsafe fallback style");
    // Put the unmodified terminal faces last, including the family WebKit
    // consults for Latin underline ink skipping.
    return html.replace(
      originalLink,
      "<style>" + style + '</style><link rel="stylesheet" href="' + sheet.url + '">',
    );
  }
  return {
    family,
    urls: { 100: masterURL },
    preload: [] as string[],
    coverage,
    available,
    prepare,
    render,
  };
}
