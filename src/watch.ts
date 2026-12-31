import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { build } from "./build.ts";
import type { BuildOptions, OutputFile } from "./build.ts";

export type BuildResult = { files: OutputFile[] } | { error: unknown };

export type WatchOptions = Required<Omit<BuildOptions, "entries">> & {
  /** Stops watching, after the current build if there is one. */
  signal: AbortSignal;
  /** Called after each build, with the files that it wrote or the error. */
  onBuild: (duration: number, result: BuildResult) => void;
};

/** Editors and git often change several files at once. */
const SETTLE_TIME = 50;

function isSource(file: string) {
  const name = path.basename(file);
  // Names without an extension can be folders that were moved or deleted.
  return !name.startsWith(".") && /^(\.[cm]?tsx?)?$/.test(path.extname(name));
}

/**
 * Builds the library, then again after each change to its sources. Other files, such as package.json and tsconfig.json,
 * are not watched, but each build reads them again.
 */
export async function watch({ signal, onBuild, ...options }: WatchOptions) {
  const { root, src } = options;
  let changed = true;
  let wake = () => {};

  // Started before the first build, so that changes made during it are not missed.
  const watcher = fs.watch(path.join(root, src), { recursive: true }, (_, file) => {
    if (file !== null && !isSource(file)) return;
    changed = true;
    wake();
  });
  signal.addEventListener("abort", () => wake(), { once: true });

  try {
    while (!signal.aborted) {
      if (!changed) {
        await new Promise<void>((resolve) => (wake = resolve));
        continue;
      }
      await sleep(SETTLE_TIME);
      changed = false;

      const start = performance.now();
      let result: BuildResult;
      try {
        result = { files: await build(options) };
      } catch (error) {
        result = { error };
      }
      if (!signal.aborted) onBuild(performance.now() - start, result);
    }
  } finally {
    watcher.close();
  }
}
