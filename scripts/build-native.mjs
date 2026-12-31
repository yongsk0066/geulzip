import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = path.join(root, "dist/native");
const crate = path.join(root, "engine/rust");
const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const name = process.platform === "win32" ? "geulzip-rust.exe" : "geulzip-rust";
const target = path.join(crate, "target");
const file = path.join(target, "release", name);
execFileSync(
  "cargo",
  ["build", "--locked", "--release", "--bin", "geulzip-rust", "--target-dir", target],
  { cwd: crate, stdio: "inherit" },
);
const info = JSON.parse(execFileSync(file, ["--info"], { encoding: "utf8" }));
if (
  info.protocol !== 2 ||
  info.versions.worker !== version ||
  info.versions.backend !== "rust" ||
  info.versions.harfbuzzLink !== "static"
)
  throw Error("The Rust binary does not match this package.");
// Ship only this build's host target. The consumer never runs a compiler.
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const output = path.join(dir, name);
copyFileSync(file, output);
chmodSync(output, 0o755);
const sha256 = createHash("sha256").update(readFileSync(output)).digest("hex");
const manifest = { version, protocol: 2, platform: process.platform, arch: process.arch, sha256 };
writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(
  "Geulzip",
  version,
  manifest.platform,
  manifest.arch,
  "· Rust + static HarfBuzz",
  info.versions.harfbuzz,
);
