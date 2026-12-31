// Recompute the native notices for the target we are packing. Keep them
// beside the worker, including WOFF2's separate C++ notice.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const worker = JSON.parse(
  execFileSync(
    path.join(root, "dist/native", "geulzip-rust" + (process.platform === "win32" ? ".exe" : "")),
    ["--info"],
    { encoding: "utf8" },
  ),
);
const metadata = JSON.parse(
  execFileSync(
    "cargo",
    [
      "metadata",
      "--format-version=1",
      "--locked",
      "--offline",
      "--filter-platform",
      worker.versions.target,
    ],
    { cwd: path.join(root, "engine/rust"), encoding: "utf8", maxBuffer: 16000000 },
  ),
);
const notices = [];
for (const dep of metadata.packages) {
  if (dep.name === "geulzip-rust") continue;
  const source =
    dep.name === "alloc-stdlib"
      ? metadata.packages.find(
          (d) => d.name === "alloc-no-stdlib" && d.repository === dep.repository,
        )
      : dep;
  const dir = path.dirname(source.manifest_path);
  const names = readdirSync(dir)
    .filter((f) => /^license(?:[.-](?:mit|bsd-3-clause|unicode))?(?:\.md|\.txt)?$/i.test(f))
    .sort();
  if (dep.name === "woofwoof") names.push("vendor/woff2/LICENSE");
  if (!names.length) throw Error("Missing license notice for " + dep.name);
  notices.push(
    [
      dep.name + " " + dep.version,
      dep.repository,
      dep.license,
      ...names.map((f) => readFileSync(path.join(dir, f), "utf8").trim()),
    ].join("\n"),
  );
}
writeFileSync(
  path.join(root, "dist/native/NOTICES.txt"),
  notices.join("\n\n" + "-".repeat(72) + "\n\n") + "\n",
);
