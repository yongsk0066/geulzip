import type { Browser, Page } from "playwright";
import { hash } from "./paths.js";
import { collect, union, type CaptureConfig } from "./collect.js";
import type { Layout, Observation, Settings } from "./types.js";

export async function settled(page: Page) {
  await page.evaluate(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await document.fonts.ready;
  });
}

export async function ready(page: Page, url: string) {
  const response = await page.goto(url, { waitUntil: "load", timeout: 45000 });
  if (response?.status() !== 200) throw Error("Failed to load article " + url);
  await page.evaluate(() => {
    const s = document.createElement("style");
    s.textContent =
      "*,*::before,*::after{transition:none!important;animation:none!important;scroll-behavior:auto!important}details::details-content{transition:none!important}";
    document.head.appendChild(s);
  });
  await settled(page);
}

export async function layout(page: Page, selector: string, trace = false): Promise<Layout> {
  function measure(css: string) {
    const article = document.querySelector<HTMLElement>(css);
    if (!article || article.offsetHeight === 0) throw Error("Missing article content " + css);
    const nodes = [
      ...document.querySelectorAll<HTMLElement>("h1,header,nav,footer"),
      ...article.querySelectorAll<HTMLElement>(
        "p,li,h2,h3,h4,h5,h6,blockquote,summary,figcaption,pre,td,th",
      ),
    ];
    const boxes = nodes.map((e) => [e.offsetWidth, e.offsetHeight]);
    return {
      width: innerWidth,
      pageWidth: document.documentElement.scrollWidth,
      bodyHeight: article.offsetHeight,
      boxes,
    };
  }
  // Reading the dimensions can realize fonts below a content-visibility boundary.
  await page.evaluate(measure, selector);
  await settled(page);
  const { boxes, ...size } = await page.evaluate(measure, selector);
  return {
    ...size,
    ...(trace ? { boxes } : {}),
    elements: boxes.length,
    digest: hash(JSON.stringify(boxes)),
  };
}

export async function openPage(browser: Browser, width: number) {
  return browser.newPage({
    viewport: { width, height: 900 },
    deviceScaleFactor: 1,
    locale: "ko-KR",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
}

export function trackFonts(page: Page) {
  const requests = new Set<string>(),
    errors = new Set<string>();
  page.on("request", (r) => {
    if (r.resourceType() === "font" || r.url().endsWith(".woff2"))
      requests.add(new URL(r.url()).pathname);
  });
  page.on("response", (r) => {
    if (r.request().resourceType() === "font" && r.status() >= 400)
      errors.add(new URL(r.url()).pathname);
  });
  page.on("requestfailed", (r) => {
    if (r.resourceType() === "font") errors.add(new URL(r.url()).pathname);
  });
  return { requests, errors };
}

// Astro's metric fallbacks reference system fonts such as Arial. A missing
// local face is normal on Linux. Never exempt a family with a URL source.
export function rejectedFonts(page: Page) {
  return page.evaluate(() => {
    const name = (value: string) => value.trim().replace(/^['"]|['"]$/g, "");
    const failed = [...document.fonts].filter((f) => f.status === "error").map((f) => f.family);
    if (!failed.length) return [];
    const local = new Set<string>(),
      web = new Set<string>();
    function inspect(rules: CSSRuleList) {
      for (const rule of rules) {
        if (rule instanceof CSSFontFaceRule) {
          const family = name(rule.style.getPropertyValue("font-family"));
          const src = rule.style.getPropertyValue("src");
          const sources = /^local\([^()]*\)(?:\s*,\s*local\([^()]*\))*$/i.test(src) ? local : web;
          sources.add(family);
        } else if (rule instanceof CSSGroupingRule) inspect(rule.cssRules);
      }
    }
    for (const sheet of document.styleSheets) {
      try {
        inspect(sheet.cssRules);
      } catch {
        // An unreadable sheet cannot prove that the failed face is local.
        return failed;
      }
    }
    return [...new Set(failed.filter((f) => !local.has(name(f)) || web.has(name(f))))].sort();
  });
}

export function sameLayout(a: Layout, b: Layout) {
  return (
    a.width === b.width &&
    a.bodyHeight === b.bodyHeight &&
    a.pageWidth === b.pageWidth &&
    a.digest === b.digest
  );
}

export async function observe(
  browser: Browser,
  origin: string,
  url: string,
  config: Settings,
  captures: CaptureConfig[] = [],
): Promise<Observation> {
  const page = await openPage(browser, config.widths[0]);
  const { requests, errors } = trackFonts(page);
  const result: Observation = { widths: [], requested: [], profiles: {} };
  for (const { variable } of captures)
    result.profiles[variable] = { by: {}, computed: [], runs: {}, chrome: {} };
  try {
    await ready(page, origin + url);
    for (const width of config.widths) {
      if (width !== config.widths[0]) {
        await page.setViewportSize({ width, height: 900 });
        await settled(page);
      }
      const data = captures.length ? await page.evaluate(collect, captures) : {};
      for (const [variable, snapshot] of Object.entries(data)) {
        const profile = result.profiles[variable];
        union(profile.by, snapshot.by);
        union(profile.chrome, snapshot.chrome);
        // Do not count a line a second time just because it is also on desktop.
        for (const [w, values] of Object.entries(snapshot.runs)) {
          if (!profile.runs[w]) profile.runs[w] = values;
          else {
            const seen = new Set(profile.runs[w]);
            profile.runs[w].push(...values.filter((v) => !seen.has(v)));
          }
        }
        profile.computed = [...new Set([...profile.computed, ...snapshot.computed])].sort();
      }
      result.widths.push(
        await layout(
          page,
          config.articles.find((a) => a.url === url)?.contentSelector ?? config.contentSelector,
        ),
      );
    }
    if (errors.size) throw Error("Font response error: " + [...errors].join(", "));
    const rejected = await rejectedFonts(page);
    if (rejected.length) throw Error("Rejected font: " + rejected.join(", "));
    result.requested = [...requests].sort();
    return result;
  } catch (error) {
    throw Error("Probe failed on " + decodeURI(url), { cause: error });
  } finally {
    await page.context().close();
  }
}
