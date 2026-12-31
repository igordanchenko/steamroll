#!/usr/bin/env node
import path from "node:path";
import { parseArgs, styleText } from "node:util";

import { build } from "./build.ts";
import type { OutputFile } from "./build.ts";
import { readJson } from "./entries.ts";
import { relativePath } from "./flatten.ts";
import { isRelative } from "./modules.ts";
import { watch } from "./watch.ts";
import type { BuildResult } from "./watch.ts";

const USAGE = `Usage: steamroll [library root] [options]

Options:
  --src <folder>        sources (default: src)
  --dist <folder>       output (default: dist)
  -p, --project <file>  compiler options (default: tsconfig.json)
  -w, --watch           rebuild when sources change
  -h, --help            show this message
  -v, --version         show the version

The paths are relative to the library root, which is the current folder by default.`;

function readVersion(): string {
  return readJson(path.join(import.meta.dirname, "../package.json")).version;
}

/** Returns the folder relative to the root, without `./` or a slash at the end. */
function normalizeFolder(root: string, option: string, folder: string) {
  const relative = relativePath(root, path.resolve(root, folder));
  if (relative === "" || isRelative(relative) || path.isAbsolute(relative)) {
    throw new Error(`${option} must be a folder inside the library root, got: "${folder}"`);
  }
  return relative;
}

/**
 * Output inside the sources would start another build in watch mode, and sources in the output can be overwritten. File
 * systems may ignore case.
 */
function rejectNested(src: string, dist: string) {
  const [first, second] = [`${src}/`.toLowerCase(), `${dist}/`.toLowerCase()];
  if (first.startsWith(second) || second.startsWith(first)) {
    throw new Error(`--src and --dist must be separate folders, got: "${src}" and "${dist}"`);
  }
}

function printError(error: unknown) {
  console.error(error instanceof Error ? error.message : error);
}

function formatDuration(duration: number) {
  const ms = Math.round(duration);
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatSize(size: number) {
  return `${(size / 1000).toFixed(2)} kB`;
}

function formatCount(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

function printDim(text: string) {
  console.log(styleText("dim", text));
}

function printHeader(verb: string, src: string) {
  console.log(`${styleText("bold", `steamroll v${readVersion()}`)} ${styleText("dim", `${verb} ${src}`)}`);
}

function printFiles(root: string, files: OutputFile[]) {
  const rows = files.map(({ file, size }) => ({ name: relativePath(root, file), size: formatSize(size) }));
  const nameWidth = Math.max(...rows.map(({ name }) => name.length));
  const sizeWidth = Math.max(...rows.map(({ size }) => size.length));
  for (const { name, size } of rows) {
    const check = styleText("green", "✓");
    console.log(`${check} ${name.padEnd(nameWidth)}  ${styleText("dim", size.padStart(sizeWidth))}`);
  }
}

function printSummary(duration: number, files: OutputFile[]) {
  const entries = files.filter(({ entry }) => entry).length;
  const chunks = files.length - entries;
  const counts = [formatCount(entries, "entry", "entries")];
  if (chunks > 0) counts.push(formatCount(chunks, "chunk", "chunks"));
  printDim(`built ${counts.join(" and ")} in ${formatDuration(duration)}`);
}

function printFailure(duration: number, error: unknown) {
  printError(error);
  console.error(`${styleText("red", "✗", { stream: process.stderr })} failed in ${formatDuration(duration)}`);
}

/** Prints the files only when their set changes, as most rebuilds only change sizes. */
function createWatchPrinter(root: string, dist: string) {
  let printed = "";
  let ready = false;
  return function printBuild(duration: number, result: BuildResult) {
    if ("error" in result) {
      printFailure(duration, result.error);
    } else {
      const layout = result.files.map(({ file }) => file).join("\n");
      if (layout !== printed) printFiles(root, result.files);
      printed = layout;
      const time = `in ${formatDuration(duration)}`;
      // Other tools often share the terminal in watch mode, so a rebuild has to make sense on its own.
      if (ready) console.log(`${styleText("green", "✓")} rebuilt ${dist} ${styleText("dim", time)}`);
      else printDim(`built ${time}`);
    }
    if (!ready) printDim("ready");
    ready = true;
  };
}

type Values = { src: string; dist: string; project: string; watch?: boolean };

async function run(folder: string, values: Values) {
  const root = path.resolve(folder);
  const src = normalizeFolder(root, "--src", values.src);
  const dist = normalizeFolder(root, "--dist", values.dist);
  rejectNested(src, dist);
  const options = { root, src, dist, project: values.project };

  printHeader(values.watch ? "watching" : "building", src);
  if (values.watch) {
    // Lets the current build remove its temporary folder. A second signal stops the process at once.
    const controller = new AbortController();
    for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => controller.abort());
    await watch({ ...options, signal: controller.signal, onBuild: createWatchPrinter(root, dist) });
  } else {
    const start = performance.now();
    let files: OutputFile[];
    try {
      files = await build(options);
    } catch (error) {
      printFailure(performance.now() - start, error);
      process.exitCode = 1;
      return;
    }
    const duration = performance.now() - start;
    printFiles(root, files);
    printSummary(duration, files);
  }
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dist: { type: "string", default: "dist" },
      help: { type: "boolean", short: "h" },
      project: { type: "string", short: "p", default: "tsconfig.json" },
      src: { type: "string", default: "src" },
      version: { type: "boolean", short: "v" },
      watch: { type: "boolean", short: "w" },
    },
  });
  if (positionals.length > 1) throw new Error(`Expected one library root, got: ${positionals.join(", ")}`);

  if (values.help) {
    console.log(USAGE);
  } else if (values.version) {
    console.log(readVersion());
  } else {
    await run(positionals[0] ?? ".", values);
  }
} catch (error) {
  printError(error);
  process.exitCode = 1;
}
