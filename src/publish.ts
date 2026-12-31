import { constants } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { readReportFile, tree } from "./paths.js";
import type { Settings } from "./types.js";

async function managed(output: string) {
  try {
    const item = await lstat(output);
    if (!item.isDirectory() || item.isSymbolicLink()) throw Error("Unexpected output type");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  try {
    const entries = await readdir(output);
    if (
      entries.sort().join("/") !== "geulzip.json/site" ||
      !(await lstat(path.join(output, "site"))).isDirectory()
    )
      throw Error("Unmanaged files");
    await readReportFile(output, true);
  } catch (cause) {
    throw Error("Refusing to replace an unmanaged directory: " + output, { cause });
  }
  return true;
}

/** Build alongside the last good preview. Never mutate Astro's input or cache. */
export async function stage<T>(
  settings: Settings,
  run: (dir: string, files: string[]) => Promise<T>,
): Promise<T> {
  const { input, output, cache } = settings;
  const parent = path.dirname(output);
  await mkdir(parent, { recursive: true });
  const lock = output + ".lock";
  await writeFile(lock, process.pid + "\n", { flag: "wx" });
  let temporary: string | undefined;
  try {
    const previous = await managed(output);
    const files = await tree(input);
    if (files.some((p) => p.split(path.sep).join("/").startsWith("_astro/geulzip/")))
      throw Error("Use an original Astro build, not compiler output");
    await mkdir(cache, { recursive: true });
    temporary = await mkdtemp(path.join(parent, ".geulzip-stage-"));
    const site = path.join(temporary, "site");
    await cp(input, site, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
      force: false,
      errorOnExist: true,
    });
    const result = await run(temporary, files);
    const backup = temporary + ".before";
    if (previous) await rename(output, backup);
    try {
      await rename(temporary, output);
    } catch (error) {
      if (previous) await rename(backup, output);
      throw error;
    }
    if (previous) await rm(backup, { recursive: true });
    return result;
  } finally {
    try {
      if (temporary) await rm(temporary, { recursive: true, force: true });
    } finally {
      await rm(lock, { force: true });
    }
  }
}
