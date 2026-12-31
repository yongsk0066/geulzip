import postcss, { type AtRule } from "postcss";
import { readFile } from "node:fs/promises";
import { declaration, unquote, updateFaces } from "./astro.js";
import type { FontOptions } from "./types.js";
import type { PagePlan } from "./astro.js";
import { resolveAsset } from "./paths.js";

// A linked sheet is kept byte-identical, including all inactive variants.
// Only emit family overrides on pages using this face. Never copy relative
// URLs, conditional selectors or general declarations into the document.
export async function linkedPlan(
  site: string,
  link: NonNullable<FontOptions["linked"]>,
  variable: string,
) {
  const { url, family, style = "normal" } = link;
  const root = postcss.parse(await readFile(resolveAsset(site, url), "utf8"), { from: url });
  const faces: AtRule[] = [];
  const rules: string[] = [];
  const urls: PagePlan["urls"] = {};
  root.walkAtRules("font-face", (node) => {
    const name = node.nodes?.find((n) => n.type === "decl" && n.prop === "font-family");
    if (!name || name.type !== "decl" || unquote(name.value) !== family) return;
    if (
      node.parent !== root ||
      node.nodes?.some(
        (n) =>
          n.type === "decl" &&
          !["font-family", "font-style", "font-weight", "font-display", "src"].includes(n.prop),
      )
    )
      throw Error("Unsupported linked font descriptors for " + family);
    const w = declaration(node, "font-weight").value;
    const src = declaration(node, "src").value;
    const variant = declaration(node, "font-style").value;
    if (!/^[1-9]00$/.test(w) || !["normal", "italic"].includes(variant))
      throw Error("Expected fixed linked weights for " + family);
    const parts = postcss.list
      .comma(src)
      .map((s) =>
        /^url\(\s*(["']?)(\/(?!\/)[a-zA-Z0-9_./%-]+\.(?:woff2?|ttf))\1\s*\)\s*format\(\s*(["']?)(woff2?|truetype)\3\s*\)$/i.exec(
          s,
        ),
      );
    const first = parts[0];
    if (!first || !first[2].endsWith(".woff2") || first[4] !== "woff2" || parts.some((x) => !x))
      throw Error("Expected local WOFF2 first for " + family);
    for (const part of parts) resolveAsset(site, part![2]);
    if (variant === style) {
      if (urls[w]) throw Error("Duplicate linked weight " + w);
      urls[w] = first[2];
    }
    faces.push(node);
  });
  // Override the family alone once the external rules are active.
  root.walkDecls(/^(font|font-family)$/, (d) => {
    const parent = d.parent;
    if (parent?.type !== "rule") return;
    const [first, ...rest] = postcss.list.comma(d.value);
    const start = d.prop === "font" ? first.trim().split(/\s+/).at(-1)! : first;
    if (unquote(start) !== family) return;
    if (parent.parent !== root || d.important || rest.some((f) => !/^["'a-zA-Z0-9_ -]+$/.test(f)))
      throw Error("Unsupported family rule for " + family);
    const stack = ["var(" + variable + ")", ...rest].join(",");
    if (d.prop === "font") {
      // A layout read can run while the linked CSS is still pending. Using
      // just the new family then inherits <strong>'s bold weight and fetches
      // a full backup. Mirror the shorthand in a low-priority layer. The
      // original unlayered font and all later overrides win once it arrives.
      const prefix = first.slice(0, first.length - start.length);
      if (!/^[a-zA-Z0-9%./+\s-]+$/.test(prefix) || !/\s$/.test(prefix))
        throw Error("Unsupported linked font shorthand for " + family);
      rules.push("@layer{" + parent.selector + "{font:" + prefix + stack + "}}");
    }
    rules.push(parent.selector + "{font-family:" + stack + "}");
  });
  if (!rules.length || !Object.keys(urls).length)
    throw Error("Missing linked family " + family + " in " + url);
  function render(
    html: string,
    ...[assets, alias, remaining, license]: Parameters<PagePlan["render"]>
  ) {
    if (!Object.keys(assets).length) return html;
    const end = html.indexOf("</head>");
    if (end < 0) throw Error("Missing document head");
    const sheet = postcss.root({ nodes: faces.map((n) => n.clone()) });
    updateFaces(sheet, family, style, assets, alias, remaining);
    const css =
      "/* Font notices: " +
      license +
      " */" +
      sheet.toString() +
      ":root{" +
      variable +
      ':"' +
      alias +
      '"}' +
      rules.join("");
    if (css.includes("<")) throw Error("Unsafe inline CSS for " + family);
    return html.slice(0, end) + "<style>" + css + "</style>" + html.slice(end);
  }
  return { family, urls, preload: [] as string[], render };
}
