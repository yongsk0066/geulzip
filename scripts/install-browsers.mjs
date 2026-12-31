import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const metadata = require("playwright/package.json");
const cli = path.resolve(
  path.dirname(require.resolve("playwright/package.json")),
  metadata.bin.playwright,
);
const extra = process.argv.includes("--all") ? ["webkit", "firefox"] : [];
// A sibling checkout may depend on an older browser revision in the same cache.
execFileSync(process.execPath, [cli, "install", "--only-shell", "chromium", ...extra], {
  env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_GC: "1" },
  stdio: "inherit",
});
