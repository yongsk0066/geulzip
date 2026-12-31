// Install the archive the same way a local blog does. Test both the bin
// shim and the ESM export without any development toolchain on PATH.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeFixture } from "./fixtures.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { version, name } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const archive = path.join(
  root,
  "artifacts",
  name.slice(1).replace("/", "-") + "-" + version + ".tgz",
);
const tmp = await realpath(await mkdtemp(path.join(tmpdir(), "geulzip-install-")));
const here = (f) => path.join(tmp, f);
const command = (file, args, env = process.env) =>
  execFileSync(file, args, { encoding: "utf8", cwd: tmp, env, maxBuffer: 16_000_000 });
try {
  await copyFile(archive, here("package.tgz"));
  const entries = command("tar", ["-tzf", "package.tgz"]).trim().split("\n");
  for (const file of [
    "dist/native/geulzip-rust",
    "dist/native/NOTICES.txt",
    "licenses/HarfBuzz.txt",
    "dist/native/manifest.json",
    "dist/index.d.ts",
    "scripts/install-browsers.mjs",
  ])
    assert.ok(entries.includes("package/" + file), file);
  assert(
    !entries.some(
      (f) => f.includes("/target/") || f.includes("/engine/") || f.includes("/.local/"),
    ),
  );
  await writeFile(
    here("package.json"),
    JSON.stringify({
      name: "offline-font-consumer",
      type: "module",
      private: true,
      dependencies: { [name]: "file:./package.tgz" },
    }),
  );
  // A frozen checkout populates pnpm's store but can skip registry metadata.
  // Resolve the consumer once, then install from its lockfile with no network.
  const install = ["install", "--ignore-scripts", "--reporter=silent"];
  command("pnpm", [...install, "--prefer-offline", "--no-frozen-lockfile"]);
  await rm(here("node_modules"), { recursive: true });
  command("pnpm", [...install, "--offline", "--frozen-lockfile"]);
  const pkg = await realpath(here("node_modules/" + name));
  assert.ok(pkg.startsWith(tmp + path.sep), "installed package outside disposable project");
  const binary = path.join(pkg, "dist/native/geulzip-rust");
  const libs =
    process.platform === "darwin" ? command("otool", ["-L", binary]) : command("ldd", [binary]);
  assert.doesNotMatch(libs, /libharfbuzz|libwoff2|libbrotli|homebrew|not found/i);
  const bin = here("tools");
  await mkdir(bin);
  await symlink(process.execPath, path.join(bin, "node"));
  // pnpm's POSIX shim and Chromium's shell wrapper use these system tools.
  for (const tool of [
    "dirname",
    "basename",
    "uname",
    "readlink",
    "sed",
    "cat",
    "sh",
    "tr",
    "cut",
    "grep",
    "env",
  ]) {
    await symlink("/usr/bin/" + tool, path.join(bin, tool));
  }
  const env = { ...process.env, PATH: bin };
  delete env.GEULZIP_ROOT;
  delete env.GEULZIP_ENGINE;
  const shim = here("node_modules/.bin/geulzip");
  const cli = (...args) => command(shim, args, env);
  const info = JSON.parse(cli("info"));
  assert.equal(info.versions.backend, "rust");
  assert.equal(info.versions.worker, version);
  assert.equal(info.versions.harfbuzzLink, "static");
  const silentTools = ["cargo", "rustc", "hb-shape", "hb-subset", "pkg-config"];
  for (const tool of silentTools)
    assert.equal(spawnSync(tool, ["--version"], { env }).error?.code, "ENOENT");
  await mkdir(here("site/fonts"), { recursive: true });
  writeFixture(here("site/fonts/test.woff2"));
  await writeFile(here("notices.txt"), "Synthetic fixture notices\n");
  const urls = ["/", "/blog/", "/blog/en/", "/blog/ja/", "/404.html"];
  for (const [i, u] of urls.entries()) {
    const dest = here("site" + u + (u.endsWith("/") ? "index.html" : ""));
    await mkdir(path.dirname(dest), { recursive: true });
    const text =
      Array.from({ length: 1150 }, (_, j) =>
        String.fromCodePoint(0xac00 + ((j * 1667) % 1951)),
      ).join("") + String.fromCharCode(0xb400 + i);
    const doc =
      '<html lang="ko"><head><meta charset="utf-8"><style>@font-face{font-family:Fixture;src:url("/fonts/test.woff2") format("woff2");font-style:normal;font-weight:400;font-display:swap}:root{--f:Fixture,sans-serif}body{font-family:var(--f)}</style><link rel="preload" as="font" crossorigin href="/fonts/test.woff2"></head><body><main><p>office 한글 日本語 ' +
      text +
      "</p></main></body></html>";
    await writeFile(dest, doc);
  }
  const config = {
    input: "site",
    output: "preview",
    cache: ".cache",
    license: "notices.txt",
    variable: "--f",
    contentSelector: "main",
    articles: urls.map((url) => ({ url, locale: "ko" })),
    strategy: { mode: "locale", minPercent: 60, maxRatio: 3 },
    features: "text",
    jobs: 2,
  };
  await writeFile(here("geulzip.config.mjs"), "export default " + JSON.stringify(config));
  await writeFile(
    here("consume.mjs"),
    'import { workerInfo,build,verify,audit } from "' +
      name +
      '"; if (![workerInfo,build,verify,audit].every(f=>typeof f==="function")) throw Error("exports");console.log(JSON.stringify(await workerInfo()));',
  );
  assert.deepEqual(JSON.parse(command(process.execPath, ["consume.mjs"], env)), info);
  cli("build");
  const report = JSON.parse(await readFile(here("preview/geulzip.json"), "utf8"));
  assert.equal(report.cache.scanHits, 0);
  assert.equal(report.cache.checked, urls.length);
  assert.equal(report.versions.engine, info.engine);
  assert.equal(report.articles[0].assets[400].length, 2);
  for (const row of report.articles) {
    const [core, tail] = row.assets[400];
    assert.equal(core.role, "shared");
    if (!tail) continue;
    assert.equal(tail.role, "page");
    assert(![...tail.text].some((c) => core.text.includes(c)));
    const html = await readFile(
      here("preview/site" + decodeURI(row.url) + (row.url.endsWith("/") ? "index.html" : "")),
      "utf8",
    );
    const faces = html.match(/@font-face\{[^}]+\}/g);
    const primary = faces.find((css) => css.includes(core.url));
    const secondary = faces.find((css) => css.includes(tail.url));
    assert(primary && !primary.includes("unicode-range"));
    assert(secondary?.includes("unicode-range:" + tail.unicodeRange));
    assert(faces.indexOf(secondary) < faces.indexOf(primary));
    assert.equal((html.match(/rel="preload"/g) ?? []).length, 1);
  }
  assert.equal(report.articles[0].assets[400][0].url, report.articles[1].assets[400][0].url);
  assert.notEqual(report.articles[0].assets[400][1].url, report.articles[1].assets[400][1].url);
  const audit = JSON.parse(cli("audit", "preview", "--json"));
  assert.equal(audit.totals.missing, 0);
  assert(audit.totals.crossPart > 0);
  cli("verify");
  cli("build");
  const preserved = await readFile(here("preview/geulzip.json"), "utf8");
  const warm = JSON.parse(preserved);
  assert.equal(warm.cache.generated, 0);
  assert.equal(warm.cache.scanHits, urls.length);
  assert.equal(warm.cache.checked, 0);
  assert.deepEqual(warm.articles, report.articles);
  const fail = (error, extra = {}) => {
    const result = spawnSync(shim, ["build"], {
      cwd: tmp,
      env: { ...env, ...extra },
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
  };
  fail(/only the Rust engine/, { GEULZIP_ENGINE: "legacy" });
  await rename(binary, binary + ".original");
  fail(/Rust worker is unavailable/);
  await writeFile(binary, "unexpected");
  await chmod(binary, 0o755);
  fail(/checksum mismatch/);
  await rm(binary);
  await rename(binary + ".original", binary);
  assert.equal(await readFile(here("preview/geulzip.json"), "utf8"), preserved);
  assert.deepEqual(JSON.parse(cli("info")), info);
  console.log(
    JSON.stringify(
      {
        version,
        platform: process.platform,
        arch: process.arch,
        info,
        toolsOnPath: ["node", "POSIX utilities"],
        links: libs.trim().split("\n").slice(1),
        cold: report.cache,
        warm: warm.cache,
        audit: audit.totals,
        rejected: ["wrong engine", "missing worker", "altered worker"],
      },
      null,
      2,
    ),
  );
} finally {
  await rm(tmp, { recursive: true, force: true });
}
