#!/usr/bin/env node
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { audit, build, verify, workerInfo } from "./index.js";
import type { Config } from "./types.js";

function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid] + sorted[mid - 1]) / 2;
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      config: { type: "string", short: "c", default: "geulzip.config.mjs" },
      browser: { type: "string", default: "chromium" },
      url: { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
      all: { type: "boolean" },
      json: { type: "boolean" },
    },
    allowPositionals: true,
  });
  const [cmd] = positionals;
  if (values.help || !cmd) {
    console.log(
      "geulzip info\ngeulzip setup [--all]\ngeulzip audit <output> [--json]\ngeulzip build --config geulzip.config.mjs\ngeulzip verify --config geulzip.config.mjs [--browser chromium|firefox|webkit] [--url /blog/article/ …]",
    );
    return;
  }
  if (cmd === "info" && positionals.length === 1) {
    console.log(JSON.stringify(await workerInfo(), null, 2));
    return;
  }
  if (cmd === "setup" && positionals.length === 1) {
    await workerInfo();
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL("../scripts/install-browsers.mjs", import.meta.url)),
        ...(values.all ? ["--all"] : []),
      ],
      { stdio: "inherit" },
    );
    return;
  }
  if (cmd === "audit") {
    if (positionals.length !== 2) throw Error("Use geulzip audit <output> [--json]");
    const result = await audit(positionals[1]);
    if (values.json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const audit of [result, ...(result.additionalFonts ?? [])]) {
        console.log(audit.variable, JSON.stringify(audit.totals));
        console.table(audit.byLocale);
      }
    }
    return;
  }
  if (positionals.length !== 1 || !["build", "verify"].includes(cmd))
    throw Error("See geulzip --help for available commands.");
  const engine = values.browser;
  if (engine !== "chromium" && engine !== "webkit" && engine !== "firefox")
    throw Error("Unsupported browser");
  const config: Config = (await import(pathToFileURL(path.resolve(values.config)).href)).default;
  const progress = (s: string) => console.log("[geulzip] " + s);
  if (cmd === "build") {
    if (values.url || engine !== "chromium")
      throw Error("Browser and URL selection are verify-only");
    const r = await build(config, progress);
    progress(
      r.articles.length +
        " pages, " +
        r.cache.generated +
        " generated, " +
        r.cache.reused +
        " reused",
    );
    for (const locale of new Set(r.articles.map((p) => p.locale))) {
      const articles = r.articles.filter((a) => a.locale === locale);
      for (const font of [r, ...(r.additionalFonts ?? [])]) {
        const uses = articles
          .map((a) => (font === r ? a : a.additionalFonts![font.variable]))
          .filter((a) => Object.keys(a.assets).length);
        if (!uses.length) continue;
        progress(
          [
            font.variable,
            locale ?? "all",
            uses.length + " pages, median bytes",
            median(uses.map((a) => a.originalBytes)),
            "→",
            median(uses.map((a) => a.compiledBytes)),
          ].join(" "),
        );
      }
    }
    progress("Ready at " + path.join(config.output, "site") + " (" + r.timesMs.total + "ms)");
  } else {
    const r = await verify(config, { engine, urls: values.url }, progress);
    if (r.resizeDifferences.length)
      progress(
        "Intermittent ResizeObserver notifications were rechecked in " +
          r.resizeDifferences.length +
          " views. See the verification report for all counts.",
      );
    if (r.existingOtherFontErrors)
      progress("Other fonts failed in both versions in " + r.existingOtherFontErrors + " views.");
    progress(
      r.views +
        " paired views matched, " +
        r.integrity.unchanged +
        " unrelated files identical. Existing script exceptions in " +
        r.existingScriptErrors +
        " reference views.",
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
