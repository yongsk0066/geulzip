import type { ByWeight, TextRule, FontOptions } from "./types.js";

export interface CaptureConfig {
  variable: string;
  linked?: FontOptions["linked"];
  family: string;
  weights: number[];
  preload: string[];
  rules: TextRule[];
  features: "all" | "text";
}

/** Runs in the browser isolated from all site scripts. Do not close over Node values. */
export function collect(inputs: CaptureConfig[]) {
  const clean = (s: string) =>
    s
      .split(",")[0]
      .trim()
      .replace(/^["']|["']$/g, "");
  function prepare(input: CaptureConfig) {
    const first = clean(
      getComputedStyle(document.documentElement).getPropertyValue(input.variable),
    );
    if (!input.linked && first !== input.family)
      throw Error("The configured family is not the active Astro variable");
    if (
      input.linked &&
      (first ||
        ![...document.styleSheets].some(
          (s) => s.href === new URL(input.linked!.url, location.href).href,
        ))
    )
      throw Error("Expected a linked stylesheet and an unassigned variable for " + input.family);
    const sets = new Map<number, Set<string>>();
    const runs: ByWeight<string[]> = {};
    const chrome: ByWeight<string> = {};
    const weights = [...input.weights].sort((a, b) => a - b);
    // CSS Fonts matching for the supported fixed, upright 100–900 faces.
    function match(value: number) {
      if (value >= 400 && value <= 500) {
        return (
          weights.find((w) => w >= value && w <= 500) ??
          weights.findLast((w) => w < value) ??
          weights[0]
        );
      }
      if (value < 400) return weights.findLast((w) => w <= value) ?? weights[0];
      return weights.find((w) => w >= value) ?? weights.at(-1)!;
    }
    function supply(weight: number, str: string) {
      if (!str) return;
      const w = match(weight);
      let chars = sets.get(w);
      if (!chars) sets.set(w, (chars = new Set()));
      const normalized = str.normalize("NFC");
      for (const c of normalized === str ? str : str + normalized) {
        if (c >= " " && c !== "\u007f") chars.add(c);
      }
    }
    function record(style: CSSStyleDeclaration, value: string, ui = false) {
      if (input.features === "text") {
        // Opting in must never silently change fractions, stylistic sets, etc.
        const unsupported = [
          ["font-feature-settings", ["normal", '"tnum"', '"tnum" 1']],
          ["font-variant-numeric", ["normal", "tabular-nums"]],
          ["font-variant-caps", ["normal"]],
          ["font-variant-east-asian", ["normal"]],
          ["font-variant-alternates", ["normal"]],
          ["font-variant-position", ["normal"]],
          ["font-variant-ligatures", ["normal", "none", "no-common-ligatures"]],
        ] as const;
        for (const [name, allowed] of unsupported) {
          const actual = style.getPropertyValue(name);
          if (actual && !allowed.some((v) => v === actual))
            throw Error('Use features: "all" for ' + name + ": " + actual);
        }
      }
      const weight = Number(style.fontWeight);
      if (!Number.isFinite(weight)) throw Error("Unknown font weight " + style.fontWeight);
      supply(weight, value);
      const w = match(weight);
      (runs[w] ??= []).push(value.normalize("NFC"));
      if (ui) chrome[w] = (chrome[w] ?? "") + value;
      if (style.textTransform === "uppercase" || style.textTransform === "capitalize")
        supply(weight, value.toUpperCase());
      if (style.textTransform === "lowercase") supply(weight, value.toLowerCase());
      if (style.textOverflow === "ellipsis" || Number.parseInt(style.webkitLineClamp, 10) > 0)
        supply(weight, "…");
    }
    function finish() {
      for (const w of input.preload) supply(Number(w), " xXo");
      // A weight introduced only by an extra UI rule need not be requested during
      // the initial paint. Computed text or a preload always takes precedence.
      const computed = [...sets.keys()].map(String);
      for (const rule of input.rules) {
        for (const el of document.querySelectorAll(rule.selector)) {
          const text = !rule.value
            ? el.textContent
            : "attribute" in rule.value
              ? el.getAttribute(rule.value.attribute)
              : "literal" in rule.value
                ? rule.value.literal
                : el instanceof HTMLElement
                  ? el.innerText
                  : null;
          if (text) for (const w of rule.weights) supply(w, text);
          if (rule.value && "literal" in rule.value) break;
        }
      }
      const result: ByWeight<string> = {};
      for (const [w, chars] of sets) {
        // Keep browser spacing probes. Without U+002D, Firefox can drop the
        // period/space or comma/space kerning in a small Pretendard title even
        // when the HarfBuzz advances match. No need to add all ten digits.
        // Symbol faces also need the probes. U+0020 prevents a complementary
        // font download, and the Latin glyphs preserve small-size rasterization.
        supply(w, " -xXo\u00a0");
        result[w] = [...chars].sort().join("");
      }
      for (const w of Object.keys(chrome)) chrome[w] = [...new Set(chrome[w])].sort().join("");
      return { by: result, computed, runs, chrome };
    }
    return { record, finish, linked: input.linked };
  }
  // Resolve CSS and walk the DOM only once per viewport. The same text node
  // must never be charged to two primary families.
  const fonts = new Map(inputs.map((f) => [f.family, prepare(f)]));
  function record(el: Element, style: CSSStyleDeclaration, value: string, ui = false) {
    const f = fonts.get(clean(style.fontFamily));
    if (!f || !value) return;
    if (
      f.linked &&
      (style.fontStyle !== (f.linked.style ?? "normal") ||
        (f.linked.selector && !el.closest(f.linked.selector)))
    )
      return;
    f.record(style, value, ui);
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const el = node.parentElement;
    if (
      !el ||
      !node.data.trim() ||
      el.closest("script,style,noscript,template,textarea,title,desc")
    )
      continue;
    record(el, getComputedStyle(el), node.data, !!el.closest("header,footer,nav"));
  }
  for (const el of document.querySelectorAll<HTMLElement>("img[alt],input,textarea")) {
    const style = getComputedStyle(el);
    for (const field of ["alt", "value", "placeholder"])
      record(el, style, el.getAttribute(field) ?? "");
    if (el.tagName === "TEXTAREA") record(el, style, el.textContent ?? "");
  }
  for (const el of document.querySelectorAll("li")) {
    record(el, getComputedStyle(el, "::marker"), "0123456789. •◦");
  }
  for (const el of document.querySelectorAll("body,body *:not(script,style,svg *,math *)")) {
    for (const pseudo of ["::before", "::after"]) {
      const style = getComputedStyle(el, pseudo);
      if (style.content.startsWith('"')) record(el, style, style.content.slice(1, -1));
    }
  }
  return Object.fromEntries(inputs.map((f) => [f.variable, fonts.get(f.family)!.finish()]));
}

export function union(current: ByWeight<string>, other: ByWeight<string>) {
  for (const [w, str] of Object.entries(other)) {
    current[w] = [...new Set((current[w] ?? "") + str)].sort().join("");
  }
  return current;
}
