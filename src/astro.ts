import { parse, type DefaultTreeAdapterTypes as Html } from "parse5";
import postcss, { type Declaration, type Root, type AtRule } from "postcss";
import { readFile } from "node:fs/promises";
import { hash, resolveAsset } from "./paths.js";
import type { Asset, ByWeight, Source } from "./types.js";

type Edit = { start: number; end: number; value: string };
type Face = { url: string; node: AtRule };
export interface PagePlan {
  family: string;
  urls: ByWeight<string>;
  preload: string[];
  render: (
    assets: ByWeight<Asset[]>,
    alias: string,
    remaining: ByWeight<string>,
    licenseUrl: string,
  ) => string;
}
const attr = (el: Html.Element, key: string) => el.attrs.find((a) => a.name === key)?.value;
function child(el: Html.ParentNode, name: string) {
  const item = el.childNodes.find((n): n is Html.Element => "tagName" in n && n.tagName === name);
  if (!item) throw Error("No <" + name + "> in input");
  return item;
}
export function unquote(s: string) {
  return s.trim().replace(/^(['"])(.*)\1$/, "$2");
}
export function declaration(rule: AtRule, prop: string) {
  const items = rule.nodes?.filter((n): n is Declaration => n.type === "decl" && n.prop === prop);
  if (items?.length !== 1) throw Error("Expected exactly one " + prop + " in @font-face");
  return items[0];
}

function extract(style: Html.Element, variable: string) {
  const css = style.childNodes.map((n) => ("value" in n ? n.value : "")).join("");
  if (!css.includes(variable)) return;
  const root = postcss.parse(css, { from: undefined });
  const candidates: Declaration[] = [];
  root.walkDecls(variable, (d) => {
    candidates.push(d);
  });
  if (candidates.length === 0) return;
  if (candidates.length !== 1) throw Error("Ambiguous Astro font variable " + variable);
  const binding = candidates[0];
  const family = unquote(postcss.list.comma(binding.value)[0]);
  if (!/^[\p{L}\p{N} _-]+$/u.test(family)) throw Error("Unsupported font family");
  const faces: ByWeight<Face> = {};
  root.walkAtRules("font-face", (node) => {
    const fam = declaration(node, "font-family");
    if (unquote(fam.value) !== family) return;
    const weight = declaration(node, "font-weight").value;
    if (
      !/^[1-9]00$/.test(weight) ||
      faces[weight] ||
      node.parent !== root ||
      declaration(node, "font-style").value !== "normal" ||
      node.nodes?.some(
        (n) =>
          n.type === "decl" &&
          ["unicode-range", "font-stretch", "font-variation-settings"].includes(n.prop),
      )
    ) {
      throw Error("Expected one normal static face per 100–900 weight for " + family);
    }
    const src = declaration(node, "src");
    // The current adapter deliberately accepts only one local, hashed WOFF2 per weight.
    const hit =
      /^url\(\s*(["']?)(\/(?!\/)[a-zA-Z0-9_.%/-]+\.woff2)\1\s*\)\s+format\(\s*(["']?)woff2\3\s*\)$/i.exec(
        src.value,
      );
    if (!hit) throw Error("Expected one site-local WOFF2 URL for weight " + weight);
    faces[weight] = { url: hit[2], node };
  });
  if (!Object.keys(faces).length) throw Error("No inline Astro @font-face for " + family);
  return { root, binding, family, style, faces };
}

/** Use source spans to preserve the article, hydration data and unrelated head markup. */
export function planPage(html: string, variable: string): PagePlan {
  const document = parse(html, { sourceCodeLocationInfo: true });
  const head = child(child(document, "html"), "head");
  const elements = head.childNodes.filter((node): node is Html.Element => "tagName" in node);
  const styles = elements
    .filter((el) => el.tagName === "style")
    .map((el) => extract(el, variable))
    .filter((x) => x !== undefined);
  if (styles.length !== 1) throw Error("Expected one Astro <Font> defining " + variable);
  const { root, binding, family, style, faces } = styles[0];
  const loc = style.sourceCodeLocation;
  if (!loc?.startTag || !loc.endTag) throw Error("Cannot find the font style boundaries");
  const begin = loc.startTag.endOffset,
    end = loc.endTag.startOffset;
  const urls = Object.fromEntries(Object.entries(faces).map(([w, f]) => [w, f.url]));
  if (new Set(Object.values(urls)).size !== Object.keys(urls).length)
    throw Error("Reused source across multiple weights");
  const preloads = elements.flatMap((el) => {
    if (
      el.tagName !== "link" ||
      attr(el, "as") !== "font" ||
      !attr(el, "rel")?.split(/\s+/).includes("preload")
    )
      return [];
    const weight = Object.keys(urls).find((w) => urls[w] === attr(el, "href"));
    if (!weight) return [];
    const location = el.sourceCodeLocation?.attrs?.href;
    if (!location) throw Error("Invalid preload href");
    return [{ weight, location }];
  });
  function render(
    assets: ByWeight<Asset[]>,
    alias: string,
    remaining: ByWeight<string>,
    licenseUrl: string,
  ) {
    const edits: Edit[] = [];
    const updated: Root = root.clone();
    updateFaces(updated, family, "normal", assets, alias, remaining);
    updated.walkDecls(variable, (d) => {
      // Both faces must share one family. A separate, still unloaded family can
      // make WebKit draw underlines through descenders on otherwise identical links.
      const fallbackFamilies = postcss.list.comma(binding.value).slice(1);
      d.value = ['"' + alias + '"', ...fallbackFamilies].join(",");
    });
    // Keep this in the existing Astro style block. A second stylesheet
    // would block rendering and require another request on most visits.
    edits.push({
      start: begin,
      end,
      value: "/* Font notices: " + licenseUrl + " */" + updated.toString(),
    });
    for (const { weight, location } of preloads) {
      if (!assets[weight]) throw Error("Missing subset for preloaded weight " + weight);
      edits.push({
        start: location.startOffset,
        end: location.endOffset,
        value: 'href="' + assets[weight][0].url + '"',
      });
    }
    let result = html;
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      result = result.slice(0, edit.start) + edit.value + result.slice(edit.end);
    }
    return result;
  }
  return { family, urls, preload: preloads.map((p) => p.weight), render };
}

export async function readSources(input: string, urls: ByWeight<string>) {
  const fonts: ByWeight<Source> = {};
  for (const [weight, url] of Object.entries(urls)) {
    const file = resolveAsset(input, url);
    const data = await readFile(file);
    if (data.toString("ascii", 0, 4) !== "wOF2") throw Error("Not a WOFF2 file " + url);
    fonts[weight] = { url, path: file, bytes: data.length, sha256: hash(data) };
  }
  return fonts;
}

/** Both input formats use identical source fallback and ordering semantics. */
export function updateFaces(
  updated: Root,
  family: string,
  style: string,
  assets: ByWeight<Asset[]>,
  alias: string,
  remaining: ByWeight<string>,
) {
  updated.walkAtRules("font-face", (node) => {
    const fam = declaration(node, "font-family");
    if (unquote(fam.value) !== family) return;
    fam.value = '"' + alias + '"';
    if (declaration(node, "font-style").value !== style) return;
    const w = declaration(node, "font-weight").value;
    const src = declaration(node, "src");
    const parts = assets[w];
    if (!parts?.length) return;
    const source = src.value;
    // Firefox can fetch a backup while the second file is still in flight.
    // Restrict the backup to exactly those scalars neither part supplies.
    if (remaining[w] === undefined) throw Error("Missing source range for " + w);
    if (remaining[w]) node.cloneBefore().append({ prop: "unicode-range", value: remaining[w] });
    // Within the optimized faces every scalar belongs to exactly one file.
    // Keep the original URL second in each src list for a failed response.
    // Put the primary face last. WebKit consults the last declared face for
    // underline ink skipping, even when the residual is a single unused glyph.
    for (const [i, asset] of parts.entries()) {
      const rule = i === 0 ? node : node.cloneBefore();
      declaration(rule, "src").value = 'url("' + asset.url + '") format("woff2"),' + source;
      if (
        !/^U\+[0-9A-F]+(?:-[0-9A-F]+)?(?:,U\+[0-9A-F]+(?:-[0-9A-F]+)?)*$/.test(asset.unicodeRange)
      )
        throw Error("Invalid Unicode range for " + w);
      // Let the primary face use its own cmap. A CSS filter on that face
      // changes WebKit's rounding of intra-line advances. It can also block
      // conjoining Jamo from shaping to a single precomposed glyph. Only the
      // residual and the complementary source need explicit range filters.
      if (i === 0) continue;
      const range = rule.nodes?.find(
        (n): n is Declaration => n.type === "decl" && n.prop === "unicode-range",
      );
      if (range) range.value = asset.unicodeRange;
      else rule.append({ prop: "unicode-range", value: asset.unicodeRange });
    }
  });
}
