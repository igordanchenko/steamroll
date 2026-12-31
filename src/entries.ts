import fs from "node:fs";
import path from "node:path";

import { findWrongCase } from "./modules.ts";
import type { FolderNames } from "./modules.ts";

export function readJson(file: string) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Collects all files in an `exports` value, whatever the conditions they are for. */
function collectTargets(exports: unknown): string[] {
  if (typeof exports === "string") return [exports];
  return typeof exports === "object" && exports !== null ? Object.values(exports).flatMap(collectTargets) : [];
}

/**
 * Derives the entries from package.json `exports`: `./dist/ssr/index.js` is built from `src/ssr/index.ts`.
 * Returns output names mapped to source paths relative to the root. Several exports can share an output.
 */
export function readEntries(root: string, src: string, dist: string) {
  const out = `./${dist}/`;
  const manifest = path.join(root, "package.json");
  const { exports } = readJson(manifest);
  const entries: Record<string, string> = {};
  const folderNames: FolderNames = new Map();

  for (const target of collectTargets(exports)) {
    // Stylesheets, package.json and the like are not ours to build, but `./dist/icons/*` can stand for JavaScript.
    const isPattern = target.startsWith(out) && /\*[^.]*$/.test(target);
    if (!isPattern && !/\.[cm]?[jt]sx?$/.test(target)) continue;

    const name = target.startsWith(out) && target.slice(out.length).match(/^(.+?)(\.d\.ts|\.js)$/)?.[1];
    if (!name || name.includes("*")) {
      throw new Error(`${manifest}: cannot build "${target}", only .js and .d.ts files in ${out} are supported`);
    }

    const source = [`${src}/${name}.ts`, `${src}/${name}.tsx`].find((file) => fs.existsSync(path.join(root, file)));
    if (!source) throw new Error(`${manifest}: "${target}" needs ${src}/${name}.ts or ${src}/${name}.tsx`);
    const wrong = findWrongCase(root, path.join(root, source), folderNames);
    if (wrong) {
      throw new Error(`${manifest}: "${target}" needs ${source}, but "${wrong.name}" is named "${wrong.actual}"`);
    }
    entries[name] = source;
  }

  if (!Object.keys(entries).length) throw new Error(`${manifest}: "exports" has no JavaScript files`);
  return entries;
}
