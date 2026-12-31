import { access, lstat, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { hash } from "./paths.js";
import type { ByWeight, Result, Source, FontProfile, Settings } from "./types.js";

const native = fileURLToPath(new URL("./native/", import.meta.url));
const binary = path.join(
  native,
  process.platform === "win32" ? "geulzip-rust.exe" : "geulzip-rust",
);
const environment = process.platform + "-" + process.arch;
export type WorkerInfo = { protocol: 2; engine: string; versions: Record<string, string> };

export async function requireWorker() {
  if (process.env.GEULZIP_ENGINE !== undefined && process.env.GEULZIP_ENGINE !== "rust")
    throw Error("Geulzip supports only the Rust engine. Unset GEULZIP_ENGINE or use rust.");
  try {
    const manifest = JSON.parse(await readFile(path.join(native, "manifest.json"), "utf8"));
    if (manifest.platform !== process.platform || manifest.arch !== process.arch)
      throw Error("Incompatible package for " + manifest.platform + "-" + manifest.arch);
    if (manifest.protocol !== 2 || !(await lstat(binary)).isFile()) throw Error("Invalid worker");
    await access(binary, constants.X_OK);
    if (hash(await readFile(binary)) !== manifest.sha256)
      throw Error("Rust worker checksum mismatch");
  } catch (cause) {
    throw Error(
      "The Geulzip Rust worker is unavailable for " +
        environment +
        ". Reinstall a matching package or run pnpm build in the Geulzip source checkout.",
      { cause },
    );
  }
}

export async function invoke<T>(input?: object): Promise<T> {
  await requireWorker();
  const child = spawn(binary, input ? [] : ["--info"], { stdio: ["pipe", "pipe", "pipe"] });
  const stdout: Buffer[] = [],
    stderr: Buffer[] = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const completed = new Promise<void>((resolve, reject) => {
    child.once("error", (cause) =>
      reject(Error("Failed to launch the Geulzip Rust worker.", { cause })),
    );
    child.stdin.on("error", (e) => {
      if ((e as NodeJS.ErrnoException).code !== "EPIPE") reject(e);
    });
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          Error(
            "Rust worker exited " +
              (signal ?? code) +
              " " +
              Buffer.concat(stderr).toString("utf8").slice(-2800),
          ),
        );
    });
  });
  child.stdin.end(input ? JSON.stringify(input) : undefined);
  await completed;
  return JSON.parse(Buffer.concat(stdout).toString("utf8")) as T;
}

export async function workerInfo(): Promise<WorkerInfo> {
  const info = await invoke<WorkerInfo>();
  if (
    info.protocol !== 2 ||
    info.versions.backend !== "rust" ||
    info.versions.harfbuzzLink !== "static"
  )
    throw Error("Unexpected native worker");
  return info;
}

export async function subset(
  fonts: ByWeight<Source>,
  profiles: FontProfile[],
  config: Settings,
  output: string,
): Promise<Result> {
  const { cache, jobs, strategy, features, articles } = config;
  const pages = profiles.map((p) => p.by);
  const result = await invoke<Result>({
    mode: "build",
    fonts,
    pages,
    strategy,
    features,
    details: profiles.map(({ runs, chrome }, i) => ({ locale: articles[i].locale, runs, chrome })),
    cache: path.join(cache, "fonts"),
    output,
    jobs,
  });
  if (result.pages.length !== pages.length || result.versions.backend !== "rust")
    throw Error("Invalid Rust subset response");
  return result;
}
