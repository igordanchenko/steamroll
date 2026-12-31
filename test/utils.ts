import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { API, formatDiagnostics, JsxEmit, ModuleKind, ScriptTarget } from "typescript/sync";

import { flatten } from "../src/flatten.ts";

export type Files = Record<string, string>;

export const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** For running the CLI without colors. On a terminal, the test runner sets `FORCE_COLOR`, which overrides `NO_COLOR`. */
export const PLAIN_ENV = { ...process.env, FORCE_COLOR: undefined, NO_COLOR: "1" };

/** The package that libraries in tests use as their `typescript`. CI also runs them with TypeScript 6. */
const compiler = process.env.TEST_TYPESCRIPT ?? "typescript";
export const TYPESCRIPT = fileURLToPath(new URL(`../node_modules/${compiler}`, import.meta.url));
const typescript = new API();

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "steamroll-")));

after(() => {
  typescript.close();
  fs.rmSync(root, { recursive: true, force: true });
});

let count = 0;

/** Writes the files to a new temporary folder. */
export function writeFiles(files: Files) {
  count += 1;
  const dir = path.join(root, String(count));
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return dir;
}

/** The least that `createLibrary` needs to build. */
export const MINIMAL_FILES = { "src/index.ts": "export const a = 1;" };

/** Creates a library with its own TypeScript. Its package.json exports `index` and `plugin`, which is empty by default. */
export function createLibrary(files: Files, compilerOptions: object = {}) {
  const root = writeFiles({
    "package.json": JSON.stringify({
      name: "library",
      type: "module",
      exports: { ".": "./dist/index.js", "./plugin": "./dist/plugin.js" },
    }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "ES2022",
        module: "NodeNext",
        types: [],
        noEmit: true,
        ...compilerOptions,
      },
      include: ["src"],
    }),
    "src/plugin.ts": "export {};",
    ...files,
  });
  fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
  fs.symlinkSync(TYPESCRIPT, path.join(root, "node_modules/typescript"), "dir");
  return { root, outDir: path.join(root, "dist") };
}

/** Runs the libraries' `tsc` with the arguments, and expects no errors. */
export function assertCompiles(args: string[]) {
  const { status, stdout } = spawnSync(process.execPath, [path.join(TYPESCRIPT, "bin/tsc"), ...args], {
    encoding: "utf8",
  });
  assert.equal(stdout, "");
  assert.equal(status, 0);
}

/** Temporary folders that a build did not remove. */
export function leftovers(root: string) {
  return fs.readdirSync(path.join(root, "node_modules")).filter((name) => name.includes("steamroll"));
}

/** Flattens the files; `entries` maps output names to files, `index.ts` by default. */
export function build(files: Files, entries: Files = { index: "index.ts" }) {
  const dir = writeFiles(files);
  const sources = Object.entries(entries).map(([name, file]) => [name, path.join(dir, file)]);
  const output = flatten({ entries: Object.fromEntries(sources) }).files;
  return Object.fromEntries([...output].map(([name, { text }]) => [name, text]));
}

export function readOutput(outDir: string, name: string) {
  return fs.readFileSync(path.join(outDir, name), "utf8");
}

export function importOutput(outDir: string, name = "index") {
  return import(pathToFileURL(path.join(outDir, `${name}.js`)).href);
}

/** Compiles flattened output to JavaScript and returns a function that imports an entry. */
export function compile(output: Files) {
  const compilerOptions = {
    target: ScriptTarget.ES2022,
    module: ModuleKind.ESNext,
    jsx: JsxEmit.React,
    verbatimModuleSyntax: true,
  };
  const files = Object.entries(output).map(([name, text]) => {
    const fileName = `${name}.tsx`;
    const result = typescript.transpileModule(text, { fileName, compilerOptions, reportDiagnostics: true });
    if (result.diagnostics?.length) throw new Error(formatDiagnostics(result.diagnostics, typescript));
    return [`${name}.js`, result.outputText];
  });
  const dir = writeFiles({ ...Object.fromEntries(files), "package.json": '{ "type": "module" }' });
  return (name = "index") => importOutput(dir, name);
}

/** Flattens and compiles the files, and imports `index`. */
export async function run(files: Files) {
  return compile(build(files))();
}
