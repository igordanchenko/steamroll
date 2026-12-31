import { spawn } from "node:child_process";
import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";

import { parseSync, Visitor } from "oxc-parser";

import { readEntries, readJson } from "./entries.ts";
import { applyEdits, flatten, relativeImport, relativePath } from "./flatten.ts";
import type { Edit } from "./flatten.ts";
import { isFile, isRelative } from "./modules.ts";

export type BuildOptions = {
  /** Folder with the library's package.json and node_modules. The other paths are relative to it. */
  root: string;
  /** Folder with the sources, `src` by default. Without `./` or a slash at the end, like `dist`. */
  src?: string;
  /** Folder for the output, `dist` by default. */
  dist?: string;
  /** File with the compiler options, `tsconfig.json` by default. */
  project?: string;
  /** Output names mapped to source paths relative to the root. Read from package.json `exports` by default. */
  entries?: Record<string, string>;
};

/** A JavaScript file that the build wrote. */
export type OutputFile = {
  /** Absolute path. */
  file: string;
  /** In bytes. */
  size: number;
  /** Whether the file is an entry, not a chunk that entries load. */
  entry: boolean;
};

function writeFile(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Removes comments, except for licenses and annotations such as `@__PURE__`, which bundlers need to drop unused code. */
function stripComments(file: string, text: string) {
  const { comments } = parseSync(file, text, { sourceType: "module", astType: "ts" });
  const removed = comments.filter(({ value }) => !/^!|[@#]__\w+__/.test(value));
  // A line break inside a comment can end a statement.
  const edits = removed.map(({ start, end, value }) => ({ start, end, text: value.includes("\n") ? "\n" : " " }));
  return applyEdits(text, edits);
}

type Chunks = { has(name: string): boolean };

/** Finds the chunk for a path. Depending on the options, `tsc` leaves out extensions and `index`. */
function findChunk(file: string, chunks: Chunks) {
  const target = file.replace(/\.js$/, "");
  return [target, path.posix.join(target, "index")].find((candidate) => chunks.has(candidate));
}

/**
 * Corrects or rejects paths that `tsc` writes for inferred types, because the temporary folder is in node_modules:
 *
 * - It can take the folder for a package: `import(".steamroll-abc123/src/types.js").Props`. Makes such paths relative.
 * - For a type that a package does not export, it writes a path to the file in the package. It reports such paths as not
 *   portable, but not from inside node_modules: `import("../../pkg/internal.js").Secret`.
 */
function fixTypePaths(text: string, name: string, chunks: Chunks) {
  const { program } = parseSync(`${name}.d.ts`, text, { sourceType: "module", astType: "ts" });
  const edits: Edit[] = [];
  new Visitor({
    TSImportType({ source: { value, start, end } }) {
      const own = value.match(/^\.steamroll-\w+\/src(?:\/(.*))?$/);
      if (own) {
        const file = own[1] ?? "";
        const chunk = findChunk(file, chunks);
        if (chunk === undefined) throw new Error(`${name}.d.ts: cannot find the output file for "${file}"`);
        edits.push({ start, end, text: JSON.stringify(relativeImport(name, chunk)) });
      } else if (
        isRelative(value) &&
        findChunk(path.posix.join(path.posix.dirname(name), value), chunks) === undefined
      ) {
        const file = value.replace(/^(\.\.?\/)+/, "");
        throw new Error(
          `${name}.d.ts: an inferred type comes from "${file}", which its package does not export: add a type annotation`,
        );
      }
    },
  }).visit(program);
  return applyEdits(text, edits);
}

function containsJsx(file: string) {
  const { program } = parseSync(file, fs.readFileSync(file, "utf8"), { lang: "jsx", sourceType: "module" });
  let found = false;
  function mark() {
    found = true;
  }
  new Visitor({ JSXElement: mark, JSXFragment: mark }).visit(program);
  return found;
}

/** Finds a path in the closest `node_modules` that has it, which may be in a parent folder. */
function findInstalled(root: string, name: string) {
  for (let folder = root; ; folder = path.dirname(folder)) {
    const file = path.join(folder, "node_modules", name);
    if (fs.existsSync(file)) return file;
    if (folder === path.dirname(folder)) return undefined;
  }
}

/** Finds the library's own `tsc`. */
function findTsc(root: string) {
  const manifest = findInstalled(root, "typescript/package.json");
  if (manifest === undefined) throw new Error(`${root}: TypeScript is not installed`);
  const { bin } = readJson(manifest);
  // `@typescript/typescript6`, installed as `typescript` to have both versions, only has `tsc6`.
  return path.join(path.dirname(manifest), bin.tsc ?? bin.tsc6);
}

/** Whether the package, or types for it, is listed in package.json or installed, maybe in a parent folder. */
function isPackage(root: string, source: string) {
  const [scope, rest] = source.split("/");
  const name = source.startsWith("@") ? `${scope}/${rest}` : scope;
  const manifest = readJson(path.join(root, "package.json"));
  const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
  if (fields.some((field) => Object.hasOwn(manifest[field] ?? {}, name))) return true;
  const types = `@types/${name.replace(/^@/, "").replace("/", "__")}`;
  return [name, types].some((other) => findInstalled(root, other) !== undefined);
}

/** `tsc` resolves path aliases, but leaves them in the output, where they mean nothing to users. */
function rejectAliases(root: string, packages: Map<string, string>) {
  for (const [source, file] of packages) {
    if (isBuiltin(source) || isPackage(root, source)) continue;
    throw new Error(
      `${file}: "${source}" is not in package.json and not installed: path aliases are not supported, use a relative path`,
    );
  }
}

/** Matches strings first, so that `//` in a URL is not taken for a comment, then what `keepStrings` removes. */
function skippingStrings(pattern: RegExp) {
  return new RegExp(`(${/"(?:[^"\\]|\\.)*"/.source})|${pattern.source}`, "g");
}

const COMMENT = skippingStrings(/\/\/[^\n]*|\/\*[\s\S]*?\*\//);
// Runs after comments are removed, so that a comment between the comma and the bracket does not hide it.
const TRAILING_COMMA = skippingStrings(/,(?=\s*[\]}])/);

function keepStrings(_match: string, string: string | undefined) {
  return string ?? "";
}

/** Reads a tsconfig file, which can have comments and trailing commas. */
function readTsconfig(file: string) {
  const text = fs.readFileSync(file, "utf8").replace(COMMENT, keepStrings).replace(TRAILING_COMMA, keepStrings);
  return JSON.parse(text);
}

/**
 * Rejects a solution-style tsconfig.json, which compiles nothing itself and lists `references`. The build extends the
 * file, and `extends` does not follow `references`, so `tsc` would use its default options. Options in the file do not
 * change that, as they can be only for editors, such as `paths`. Leaves a file that cannot be read to `tsc`, which
 * reports it better.
 */
function rejectSolutionConfig(file: string) {
  let config;
  try {
    config = readTsconfig(file);
  } catch {
    return;
  }
  const { references, files, include } = config;
  if (references?.length && files?.length === 0 && !include?.length) {
    throw new Error(
      `${file}: has "references" but no files of its own, and steamroll does not follow them: use -p with the file that has the compiler options for the library`,
    );
  }
}

/** Adds a hint to errors with a position in a chunk, as its path can look like that of a source file. */
function explainPositions(output: string) {
  if (!/^(src|js)\/.+\(\d+,\d+\): error /m.test(output)) return output;
  return `${output}\n\nThe positions are in the flattened code, not in your files: see "Errors" in the README of steamroll.`;
}

function compile(tsc: string, project: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [tsc, "-p", project, "--pretty", "false"], { cwd: path.dirname(project) });
    let output = "";
    child.stdout.on("data", (data) => (output += data));
    child.stderr.on("data", (data) => (output += data));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(explainPositions(output.trim()) || `tsc exited with code ${code}`));
    });
  });
}

/**
 * Flattens the library and compiles it. Leaves the output folder alone unless everything succeeds. Returns the files
 * with entries first.
 */
export async function build({
  root,
  src = "src",
  dist = "dist",
  project = "tsconfig.json",
  entries = readEntries(root, src, dist),
}: BuildOptions): Promise<OutputFile[]> {
  const outDir = path.join(root, dist);
  const baseConfig = path.resolve(root, project);
  const manifest = path.join(root, "package.json");
  const { type } = readJson(manifest);
  if (type !== "module") throw new Error(`${manifest}: "type" must be "module", CommonJS is not supported`);

  const tsc = findTsc(root);
  // The error from `tsc` would name a temporary file. It also adds a missing `.json`, but the check below does not.
  if (!isFile(baseConfig)) {
    throw new Error(`${baseConfig}: not a file, but compiler options come from it`);
  }
  rejectSolutionConfig(baseConfig);
  const sources = Object.entries(entries).map(([name, file]) => [name, path.resolve(root, file)]);
  const { files: chunks, packages } = flatten({ entries: Object.fromEntries(sources) });
  rejectAliases(root, packages);

  // Inside node_modules, so that packages and `types` resolve as they do for the library itself.
  const modules = path.join(root, "node_modules");
  fs.mkdirSync(modules, { recursive: true });
  const temp = fs.mkdtempSync(path.join(modules, ".steamroll-"));

  try {
    // The module format depends on the closest package.json.
    writeFile(path.join(temp, "package.json"), JSON.stringify({ type }));
    // Without JSX, `.ts` is safer: `.tsx` needs the `jsx` option and does not allow `<T>() => {}`.
    const files = [...chunks].map(([name, { text, hasJsx }]) => {
      const file = `${name}.${hasJsx ? "tsx" : "ts"}`;
      writeFile(path.join(temp, "src", file), text);
      writeFile(path.join(temp, "js", file), stripComments(file, text));
      return file;
    });

    const run = (name: string, rootDir: string, options: object) => {
      const configFile = path.join(temp, `tsconfig.${name}.json`);
      const compilerOptions = {
        noEmit: false,
        noEmitOnError: true,
        removeComments: false,
        rootDir,
        outDir: "out",
        declarationDir: null,
        sourceMap: false,
        inlineSourceMap: false,
        inlineSources: false,
        declarationMap: false,
        // Errors without source maps.
        sourceRoot: null,
        mapRoot: null,
        composite: false,
        incremental: false,
        tsBuildInfoFile: null,
        // Would remove declarations marked `@internal`, but not their names in the export lists.
        stripInternal: false,
        // Needs `noEmit`, and the flattened imports do not use it.
        allowImportingTsExtensions: false,
        // Declarations that no entry uses are not exported any more.
        noUnusedLocals: false,
        ...options,
      };
      const config = {
        extends: relativePath(temp, baseConfig),
        compilerOptions,
        files: files.map((file) => `${rootDir}/${file}`),
        include: [],
        exclude: [],
        references: [],
      };
      writeFile(configFile, JSON.stringify(config));
      return compile(tsc, configFile);
    };

    // JavaScript is compiled without comments and declarations with them, hence two runs. One type check is enough.
    const results = await Promise.allSettled([
      run("types", "src", { declaration: true, emitDeclarationOnly: true }),
      run("js", "js", { declaration: false, emitDeclarationOnly: false, isolatedDeclarations: false, noCheck: true }),
    ]);
    // Wait for both before cleaning up, then report the type check first.
    for (const result of results) if (result.status === "rejected") throw result.reason;

    // "preserve" writes `.jsx` files, and "react-native" leaves JSX in `.js`.
    for (const [name, { hasJsx }] of chunks) {
      const file = path.join(temp, "out", `${name}.js`);
      let problem = "";
      if (!fs.existsSync(file)) problem = "was not written";
      else if (hasJsx && containsJsx(file)) problem = "still has JSX";
      if (problem) {
        throw new Error(`${root}: "${name}.js" ${problem}: "jsx": "preserve" and "react-native" are not supported`);
      }
    }

    for (const name of chunks.keys()) {
      const file = path.join(temp, "out", `${name}.d.ts`);
      const text = fixTypePaths(fs.readFileSync(file, "utf8"), name, chunks);
      fs.writeFileSync(file, text);
    }

    fs.cpSync(path.join(temp, "out"), outDir, { recursive: true });

    const others = [...chunks.keys()].filter((name) => !Object.hasOwn(entries, name));
    return [...Object.keys(entries), ...others.sort()].map((name) => {
      const file = path.join(outDir, `${name}.js`);
      const entry = Object.hasOwn(entries, name);
      return { file, size: fs.statSync(file).size, entry };
    });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
