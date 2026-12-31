import path from "node:path";

import { DefinitionType, ScopeType } from "@typescript-eslint/scope-manager";
import type { Reference, Scope, Variable } from "@typescript-eslint/scope-manager";

import {
  ANONYMOUS_DEFAULT,
  contains,
  fail,
  getOrInsert,
  hasRuntimeName,
  isAmbient,
  isClientDirective,
  isImport,
  isInAmbientCode,
  isRelative,
  isTypeReference,
  parseModule,
  resolveVariable,
} from "./modules.ts";
import type { Augmentation, FolderNames, ImportedName, Module, Node } from "./modules.ts";

export type FlattenOptions = {
  /** Output names mapped to absolute source paths, e.g. `{ "plugins/index": "/lib/src/plugins/index.ts" }`. */
  entries: Record<string, string>;
};

/** TypeScript source of one output file. */
export type FlattenedFile = { text: string; hasJsx: boolean };

export type FlattenResult = {
  /** By output name. */
  files: Map<string, FlattenedFile>;
  /** Packages that the source imports, mapped to a file that does. */
  packages: Map<string, string>;
};

/** What a name ultimately refers to, once imports and re-exports have been followed. */
type Binding =
  | { kind: "external"; key: string; source: string; name: string }
  | { kind: "local"; key: string; module: Module; name: string }
  /** Declared only inside a `declare module` block; belongs to the augmented module. */
  | { kind: "augmented"; key: string; module: Module; name: string };

/**
 * `typeOnly` is set when the name went through `import type` or `export type`, or has no value. `client` is the file
 * with "use client" that the name went through, if any.
 */
type Resolution = { binding: Binding; typeOnly: boolean; client?: string };

type Use = Resolution & { reference: Reference };

export type Edit = { start: number; end: number; text: string };

/** A name in the braces of an import or export. */
type Specifier = { name: string; alias: string; typeOnly: boolean };

/** A file that others can import from. */
type Output = { exports: Map<string, Resolution> };

type Chunk = Output & {
  name: string;
  modules: Module[];
  /** All entries whose code is in the chunk. The first one is the chunk's own file, and the others are facades. */
  entries: string[];
  /** Names exported only because `declare module` blocks extend them. */
  extended: Set<string>;
  /** Printed with "use client". */
  client: boolean;
  /** Binding keys mapped to names in the chunk's scope, and the reverse. */
  names: Map<string, string>;
  taken: Set<string>;
  /** Binding keys mapped to the names that `declare module "pkg"` blocks use for them in the source. */
  blockNames: Map<string, Set<string>>;
  externals: Map<string, Resolution>;
  /** From other chunks, with the source file that needs the name. */
  internals: Map<Chunk, Map<string, Resolution & { file: string }>>;
  /** Other chunks that this one loads at run time, with the source file responsible. */
  loads: Map<Chunk, string>;
};

/** Relative path with forward slashes on every platform, for chunk names and error messages. */
export function relativePath(from: string, to: string) {
  return path.relative(from, to).replaceAll(path.sep, "/");
}

export function relativeImport(from: string, to: string) {
  // With the extension, as a chunk can have the same name as a folder: `utils.js` next to `utils/index.js`.
  const relative = path.posix.relative(path.posix.dirname(from), `${to}.js`);
  // Names of files and folders can start with a dot, too.
  return isRelative(relative) ? relative : `./${relative}`;
}

/** Names of exports can be strings: `export { a as "b-c" }`. */
function isIdentifier(name: string) {
  return /^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u.test(name);
}

function printSpecifier({ name, alias, typeOnly }: Specifier) {
  const [from, to] = [name, alias].map((text) => (isIdentifier(text) ? text : JSON.stringify(text)));
  return `${typeOnly ? "type " : ""}${from === to ? from : `${from} as ${to}`}`;
}

/**
 * `import { type T }` would still load the file at run time, which can crash cycles made only of types;
 * `import type { T }` does not. The same goes for exports.
 */
function printFrom(keyword: "import" | "export", specifiers: Specifier[], source: string) {
  const typeOnly = specifiers.every((specifier) => specifier.typeOnly);
  const names = specifiers.map((specifier) => printSpecifier(typeOnly ? { ...specifier, typeOnly: false } : specifier));
  return `${keyword}${typeOnly ? " type" : ""} { ${names.join(", ")} } from "${source}";`;
}

function toIdentifier(name: string) {
  return name.replace(/[^\w$]+/g, "_").replace(/^(?=\d)/, "_");
}

function removeExtension(file: string) {
  return file.replace(/(\.d)?\.tsx?$/, "");
}

function defaultName(file: string) {
  const name = path.basename(removeExtension(file));
  return toIdentifier(name === "index" ? path.basename(path.dirname(file)) : name);
}

/** Names that declarations cannot have. File names can be among them, and give unnamed default exports their name. */
const RESERVED = new Set(
  (
    "arguments await break case catch class const continue debugger default delete do else enum eval export extends " +
    "false finally for function if implements import in instanceof interface let new null package private protected " +
    "public return static super switch this throw true try typeof var void while with yield"
  ).split(" "),
);

/** Names that classes cannot have, although variables can. */
const TYPE_NAMES = new Set("any bigint boolean never number object string symbol undefined unknown void".split(" "));

export function commonDirectory(files: string[]) {
  return files
    .map((file) => path.dirname(file))
    .reduce((common, folder) => {
      while (folder !== common && !folder.startsWith(common.endsWith(path.sep) ? common : common + path.sep)) {
        const parent = path.dirname(common);
        // Only on Windows, between drives.
        if (parent === common) throw new Error(`source files have no folder in common: ${common} and ${folder}`);
        common = parent;
      }
      return common;
    });
}

/**
 * Notes that the chunk loads another one at run time. The first file responsible is kept. Every such load must be
 * recorded here, as `rejectCycles` relies on it.
 */
function noteLoad(chunk: Chunk, home: Chunk, file: string) {
  if (home !== chunk) getOrInsert(chunk.loads, home, () => file);
}

/** Applies edits to the text; of overlapping edits, the first one wins. */
export function applyEdits(text: string, edits: Edit[]) {
  let position = 0;
  let result = "";
  for (const { start, end, text: replacement } of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (start < position) continue;
    result += text.slice(position, start) + replacement;
    position = end;
  }
  return result + text.slice(position);
}

/** Flattens modules into chunks. */
export function flatten({ entries }: FlattenOptions): FlattenResult {
  const modules = new Map<string, Module>();
  const folderNames: FolderNames = new Map();
  const chunkOf = new Map<Module, Chunk>();
  const chunks = new Map<string, Chunk>();
  /** Names added to a module by `declare module` blocks elsewhere. */
  const augmentedNames = new Map<Module, Set<string>>();
  /** Keys of bindings used as JSX tags. */
  const components = new Set<string>();
  /** Where bindings are used, by key, to choose names that no local variable there has. */
  const references = new Map<string, Reference[]>();

  function load(file: string) {
    return getOrInsert(modules, file, () => parseModule(file, folderNames));
  }

  /**
   * The given files and everything they load at run time, in execution order. Does not go past a boundary. Imports of
   * types are followed on request. They do not affect the order, as they may close a cycle that does not exist at run
   * time.
   */
  function collectModules(files: string[], withTypes: boolean, isBoundary: (module: Module) => boolean = () => false) {
    const seen = new Set<Module>();
    const result = new Set<Module>();
    const walk = (file: string) => {
      const module = load(file);
      if (seen.has(module) || isBoundary(module)) return;
      seen.add(module);
      for (const { file: target } of module.loads) if (target) walk(target);
      result.add(module);
    };
    files.forEach(walk);
    // Also visits the modules added by the loop itself.
    if (withTypes) for (const module of result) module.dependencies.forEach(walk);
    return result;
  }

  /** Modules in execution order, with the entries that reach them. */
  function findReached(withTypes: boolean) {
    const reachedBy = new Map<Module, Set<string>>();
    for (const [entry, file] of Object.entries(entries)) {
      for (const module of collectModules([file], withTypes))
        getOrInsert(reachedBy, module, () => new Set()).add(entry);
    }
    return reachedBy;
  }

  // Imports of types load nothing, so they only place modules that never run. Otherwise a type that shared code
  // takes from an entry would move that code into the entry. A module without code never runs, even if the import
  // does not say that it is for types: `export * from "./types.js"`.
  const reachedBy = findReached(true);
  const runBy = findReached(false);
  const entryFiles = new Set(Object.values(entries));

  function isRun(module: Module) {
    return runBy.has(module) && (module.hasCode || entryFiles.has(module.file));
  }

  // Client and server code never share a chunk. Modules reached only through "use client" are client code.
  // Server modules that client code also uses are kept apart from the rest: an entry may re-export client
  // chunks, and would otherwise import them and be imported by them.
  const directives = [...reachedBy.keys()].filter((module) => module.hasClientDirective);
  function findReach(withTypes: boolean) {
    return {
      entries: withTypes ? reachedBy : runBy,
      server: collectModules(Object.values(entries), withTypes, (module) => module.hasClientDirective),
      client: collectModules(
        directives.map(({ file }) => file),
        withTypes,
      ),
    };
  }
  const reach = findReach(true);
  const runtimeReach = findReach(false);

  /** What decides where the module goes: only run-time imports if it runs, or else all of them. */
  function reachOf(module: Module) {
    return isRun(module) ? runtimeReach : reach;
  }

  function isUsedBy(side: "server" | "client", module: Module) {
    return reachOf(module)[side].has(module);
  }

  function groupKey(module: Module) {
    const names = reachOf(module).entries.get(module)!;
    const sides = [isUsedBy("server", module) ? "server" : "", isUsedBy("client", module) ? "client" : ""];
    return [...sides, ...[...names].sort()].join("|");
  }

  const groupOf = new Map([...reachedBy.keys()].map((module) => [module, groupKey(module)]));
  const entriesOf = Map.groupBy(Object.keys(entries), (entry) => groupOf.get(load(entries[entry]))!);
  const sourceRoot = commonDirectory([...groupOf.keys()].map(({ file }) => file));

  /** Folders below the source root, with all modules inside. */
  const folders = new Map<string, Module[]>();
  for (const module of groupOf.keys()) {
    for (let folder = path.dirname(module.file); folder !== sourceRoot; folder = path.dirname(folder)) {
      getOrInsert(folders, folder, () => []).push(module);
    }
  }

  /**
   * Whether anything directly in the folder, a file or a subfolder, imports something else in it. If not, one
   * chunk would only make users of one part load the others.
   */
  function isConnected(folder: string, inside: Module[]) {
    const childOf = (file: string) => file.slice(folder.length + 1).split(path.sep)[0];
    const files = new Set(inside.map(({ file }) => file));
    return (
      new Set([...files].map(childOf)).size === 1 ||
      inside.some(({ file, loads }) =>
        loads.some(({ file: other }) => other && files.has(other) && childOf(other) !== childOf(file)),
      )
    );
  }

  /** Folders that belong to one group as a whole, with whether they are connected. */
  const ownedFolders = new Map<string, boolean>();
  for (const [folder, inside] of folders) {
    if (new Set(inside.map((module) => groupOf.get(module))).size === 1) {
      ownedFolders.set(folder, isConnected(folder, inside));
    }
  }

  const entryNames = new Set(Object.keys(entries).map((entry) => entry.toLowerCase()));

  /** Names the chunk after an entry in the same group, or else after a folder or file. */
  function nameChunk(module: Module) {
    const group = groupOf.get(module)!;
    const entry = entriesOf.get(group)?.[0];
    if (entry !== undefined) return { name: entry, origin: `entry "${entry}"` };

    // The highest folder that belongs to the group as a whole, or else the file itself.
    let owner = module.file;
    for (let folder = path.dirname(module.file); ownedFolders.has(folder); folder = path.dirname(folder)) {
      if (ownedFolders.get(folder)) owner = folder;
    }
    const relative = relativePath(sourceRoot, owner);
    if (owner !== module.file) {
      // `button.ts` can be an entry next to the folder `button`. File systems may ignore case.
      const name = entryNames.has(relative.toLowerCase()) ? `${relative}/index` : relative;
      return { name, origin: `folder "${relative}"` };
    }
    return { name: removeExtension(relative), origin: `file "${relative}"` };
  }

  /** What each output file is made from, to report name clashes. File systems may ignore case. */
  const outputs = new Map<string, string>();
  function claimOutput(name: string, origin: string) {
    const existing = outputs.get(name.toLowerCase());
    if (existing !== undefined && existing !== origin) {
      throw new Error(`"${name}.js" would be written twice: for ${existing} and for ${origin}`);
    }
    outputs.set(name.toLowerCase(), origin);
  }
  for (const entry of Object.keys(entries)) claimOutput(entry, `entry "${entry}"`);

  // Modules that run come first, in the order in which they do. In `reachedBy`, a type that one entry uses can put
  // a module before others that only a later entry runs.
  for (const module of new Set([...runBy.keys(), ...reachedBy.keys()])) {
    const { name, origin } = nameChunk(module);
    claimOutput(name, origin);
    const chunk = getOrInsert(chunks, name, (): Chunk => ({
      name,
      modules: [],
      entries: entriesOf.get(groupOf.get(module)!) ?? [],
      client: !isUsedBy("server", module),
      names: new Map(),
      taken: new Set(),
      blockNames: new Map(),
      externals: new Map(),
      internals: new Map(),
      loads: new Map(),
      exports: new Map(),
      extended: new Set(),
    }));
    chunk.modules.push(module);
    chunkOf.set(module, chunk);
    for (const { node, target, names: added } of module.augmentations) {
      const augmented = modules.get(target);
      if (!augmented) {
        fail(module.file, `declare module ${module.text.slice(...node.id.range)}: not part of the library`);
      }
      const all = getOrInsert(augmentedNames, augmented, () => new Set());
      added.forEach((name) => all.add(name));
    }
  }

  /** Entries that share the chunk of another one. Their files have no code, and only re-export from chunks. */
  const entryFacades = new Map(
    [...chunks.values()].flatMap((chunk) =>
      chunk.entries.slice(1).map((name): [string, Output] => [name, { exports: new Map() }]),
    ),
  );

  /** The chunk with the entry's own code. */
  function entryChunk(entry: string) {
    return chunkOf.get(load(entries[entry]))!;
  }

  function entryOutput(entry: string): Output {
    return entryFacades.get(entry) ?? entryChunk(entry);
  }

  /** The chunk that declares the binding. */
  function homeOf(binding: Exclude<Binding, { kind: "external" }>) {
    return chunkOf.get(binding.module)!;
  }

  /** Resolves a name that one module gets from another. */
  function resolveFrom(file: string, name: string, typeOnly: boolean, trail: string[]) {
    const target = load(file);
    const found = resolveExport(target, name, trail);
    if (!found) return undefined;
    const client = target.hasClientDirective ? target.file : found.client;
    return { ...found, typeOnly: typeOnly || found.typeOnly, client };
  }

  function resolveImported(
    module: Module,
    { source, file, name, typeOnly }: ImportedName,
    trail: string[],
  ): Resolution {
    if (!file) {
      return { binding: { kind: "external", key: `external:${source}:${name}`, source, name }, typeOnly };
    }
    return resolveFrom(file, name, typeOnly, trail) ?? fail(module.file, `"${source}" has no export named "${name}"`);
  }

  function resolveLocal(module: Module, name: string, trail: string[] = []): Resolution {
    const imported = module.imports.get(name);
    if (imported) return resolveImported(module, imported, trail);
    const variable = module.scope.set.get(name);
    if (!variable && name !== ANONYMOUS_DEFAULT) fail(module.file, `"${name}" is not declared`);
    return {
      binding: { kind: "local", key: `local:${module.file}:${name}`, module, name },
      // A declared value does not exist in JavaScript, and exporting it would crash there.
      typeOnly: variable ? !variable.isValueVariable || (isAmbient(variable) && !module.isDeclaration) : false,
    };
  }

  /** Results of `resolveExport`. Only complete ones: within a cycle of `export *`, they depend on the trail. */
  const resolvedExports = new Map<Module, Map<string, Resolution | undefined>>();

  function resolveExport(module: Module, name: string, trail: string[] = []) {
    if (trail.length) return findExport(module, name, trail);
    const resolved = getOrInsert(resolvedExports, module, () => new Map());
    return getOrInsert(resolved, name, () => findExport(module, name, trail));
  }

  function findExport(module: Module, name: string, trail: string[]): Resolution | undefined {
    const step = `${module.file}:${name}`;
    if (trail.includes(step)) return undefined;
    trail = [...trail, step];

    const exported = module.exports.get(name);
    if (exported) {
      const found =
        "local" in exported ? resolveLocal(module, exported.local, trail) : resolveImported(module, exported, trail);
      return {
        ...found,
        typeOnly: found.typeOnly || exported.typeOnly,
      };
    }

    if (name === "default") return undefined;

    let result: Resolution | undefined;
    for (const star of module.stars) {
      const found = resolveFrom(star.file, name, star.typeOnly, trail);
      if (!found) continue;
      if (result && result.binding.key !== found.binding.key) fail(module.file, `"${name}" is exported twice`);
      // `export *` exports the value, even if `export type *` has the same name.
      if (!result || (result.typeOnly && !found.typeOnly)) result = found;
    }
    if (!result && augmentedNames.get(module)?.has(name)) {
      return { binding: { kind: "augmented", key: `augmented:${step}`, module, name }, typeOnly: true };
    }
    return result;
  }

  /** The module and those from which it has `export *`, also through others, in source order. */
  function starModules(module: Module, reached = new Set<Module>()) {
    if (reached.has(module)) return reached;
    reached.add(module);
    for (const { file } of module.stars) starModules(load(file), reached);
    return reached;
  }

  /** Exported names, own first, then `export *` in source order. */
  function exportedNames(module: Module) {
    const names = new Set(module.exports.keys());
    for (const other of starModules(module)) {
      for (const name of other.exports.keys()) if (name !== "default") names.add(name);
    }
    return names;
  }

  /** Values from a `.d.ts` file cannot be used by code, as they must be in JavaScript. */
  function rejectJavaScript({ binding, typeOnly }: Resolution, name: string, file: string) {
    if (typeOnly || binding.kind !== "local" || !binding.module.isDeclaration) return;
    const source = path.basename(binding.module.file);
    fail(file, `"${name}" has only types, in ${source}, and only TypeScript sources are supported`);
  }

  /** Chunks can only import a declared value as a type, because it does not exist in JavaScript. */
  function rejectImportedGlobal({ binding }: Resolution, name: string, user: Module, identifier: Node) {
    if (binding.kind !== "local" || homeOf(binding) === chunkOf.get(user)) return;
    const variable = binding.module.scope.set.get(binding.name);
    if (!variable || !isAmbient(variable) || isInAmbientCode(user, identifier)) return;
    const source = relativePath(sourceRoot, binding.module.file);
    // Only the original name exists at run time.
    const alias = name === binding.name ? "" : `, and use it instead of "${name}"`;
    fail(
      user.file,
      `"${binding.name}" is only declared in ${source}, which is not in the same output file: declare it here ` +
        `instead of importing it${alias}`,
    );
  }

  /**
   * Names are imported from where they are declared, which skips a file with "use client" that only passes them on.
   * Server code must not use them if nothing marks the place that they come from.
   */
  function rejectLostDirective({ binding, typeOnly, client }: Resolution, name: string, user: Module) {
    if (typeOnly || client === undefined || !isUsedBy("server", user)) return;
    if (binding.kind === "external") {
      fail(
        client,
        `"${name}" from "${binding.source}" would lose "use client", assign it to a new constant or mark it as a type`,
      );
    }
    if (homeOf(binding).client) return;
    const file = relativePath(sourceRoot, binding.module.file);
    fail(
      client,
      `"${name}" would lose "use client", as server code also uses ${file}: add the directive to that file, or move ` +
        "what server code needs to another one",
    );
  }

  function entryExports(entry: string) {
    const module = load(entries[entry]);
    const result = new Map<string, Resolution>();
    for (const name of exportedNames(module)) {
      const found = resolveExport(module, name)!;
      // The block that declares an augmented name already exports it from the file that it extends.
      if (found.binding.kind === "augmented" && homeOf(found.binding) === entryOutput(entry)) continue;
      rejectJavaScript(found, name, entries[entry]);
      rejectLostDirective(found, name, module);
      result.set(name, found);
    }
    return result;
  }

  /** Modules from which the entry has `export *`, also through others, and that `declare module` blocks extend. */
  function findOpenModules(entry: string) {
    return [...starModules(load(entries[entry]))].filter((module) => augmentedNames.has(module));
  }

  /**
   * Lists of names replace `export *` in the output, but cannot include the types that `declare module` blocks
   * in other files add. So the entry also passes on every type of the files that such blocks extend.
   */
  function printOpenExports(entry: string) {
    const homes = new Set(findOpenModules(entry).map((module) => chunkOf.get(module)!));
    const others = [...homes].filter((home) => home.name !== entry);
    return others.map((home) => `export type * from "${relativeImport(entry, home.name)}";`);
  }

  /** Whether a variable between a use of the binding and the top level has the name. */
  function isShadowed(key: string, name: string) {
    return references.get(key)?.some(({ from, identifier }) => {
      // Also keeps the inner scope of a class from counting, which has the name of the class itself.
      if (identifier.name === name) return false;
      for (let scope: Scope | null = from; scope && scope.type !== ScopeType.module; scope = scope.upper) {
        if (scope.set.has(name)) return true;
      }
      return false;
    });
  }

  /** The name to use for the binding if it is a JSX tag, as those in lower case are HTML elements. */
  function tagName(key: string, name: string) {
    return components.has(key) ? name.replace(/^[a-z]/, (letter) => letter.toUpperCase()) : name;
  }

  function claim(chunk: Chunk, { key, name: original }: Binding, wanted: string) {
    getOrInsert(chunk.names, key, () => {
      // Exports of the package are in scope in these blocks, too. The name in the source is not one of them, but the
      // original name of an aliased import can be. A name with a suffix is safe.
      const blockNames = [...(chunk.blockNames.get(key) ?? [])];
      if (blockNames.length) [wanted] = blockNames;
      wanted = tagName(key, wanted);
      const isReserved = RESERVED.has(wanted) || (original === ANONYMOUS_DEFAULT && TYPE_NAMES.has(wanted));
      let name = isReserved || blockNames.some((other) => other !== wanted) ? `${wanted}$1` : wanted;
      for (let i = 1; chunk.taken.has(name) || isShadowed(key, name); i += 1) name = `${wanted}$${i}`;
      chunk.taken.add(name);
      return name;
    });
  }

  /** Finds the module-level variable behind a reference, or undefined if it refers to something else. */
  function moduleVariable(module: Module, variable: Variable) {
    if (variable.scope === module.scope) return variable;
    // A class also declares its own name in an inner scope.
    const outer = module.scope.set.get(variable.name);
    const sameClass = variable.defs.some(
      (def) => def.type === DefinitionType.ClassName && outer?.defs.some(({ node }) => node === def.node),
    );
    return sameClass ? outer : undefined;
  }

  /** Inside the block, the target's own declarations are in scope and win over the enclosing module's. */
  function resolveInAugmentation({ target, names }: Augmentation, name: string) {
    if (names.has(name)) return undefined;
    const module = load(target);
    const exported = module.exports.get(name);
    const declared = exported && "local" in exported && exported.local === name && !module.imports.has(name);
    const augmented = !exported && augmentedNames.get(module)?.has(name);
    return declared || augmented ? resolveExport(module, name) : undefined;
  }

  const printedDefaults = new Set<Node>([...modules.values()].flatMap((module) => module.anonymousDefaults));

  function isRemoved(node: Node) {
    return (
      isClientDirective(node) ||
      node.type === "ImportDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      (node.type === "ExportNamedDeclaration" && !node.declaration) ||
      (node.type === "ExportDefaultDeclaration" && node.declaration.type === "Identifier" && !printedDefaults.has(node))
    );
  }

  /** Keys of bindings that code uses, not only types. */
  const usedByCode = new Set<string>();

  const usesOf = new Map<Module, Use[]>();

  // Resolve every reference to a module-level name.
  for (const chunk of chunks.values()) {
    for (const module of chunk.modules) {
      const uses: Use[] = [];
      usesOf.set(module, uses);
      const removed = module.body.filter(isRemoved);

      for (const reference of module.references) {
        const { identifier } = reference;
        const { name } = identifier;
        if (typeof name !== "string" || removed.some((node) => contains(node, identifier))) continue;

        const resolved = resolveVariable(reference);
        const variable = resolved && moduleVariable(module, resolved);
        if (resolved && !variable) continue;

        const augmentation = module.augmentations.find(({ node }) => contains(node, identifier));
        const found =
          (augmentation && resolveInAugmentation(augmentation, name)) ??
          (variable ? resolveLocal(module, name) : undefined);
        if (!found) {
          // Types can use the global `React` without an import. It is the same as the imported one.
          const isReact = name === "React" && isTypeReference(module, reference);
          if (!isReact || !chunk.modules.some(({ imports }) => imports.get(name)?.source === "react")) {
            chunk.taken.add(name);
          }
          continue;
        }
        if (module.parents.get(identifier)?.type === "JSXOpeningElement") components.add(found.binding.key);
        if (
          augmentation &&
          found.binding.kind === "augmented" &&
          homeOf(found.binding) === chunkOf.get(load(augmentation.target))
        ) {
          continue;
        }
        getOrInsert(references, found.binding.key, () => []).push(reference);
        // Blocks in other files put the names that they declare in scope here. `tsc` would then drop the import as unused,
        // although users may not load those files. Another name keeps it.
        if (
          augmentation &&
          !augmentation.names.has(name) &&
          found.binding.kind !== "external" &&
          homeOf(found.binding) !== chunk &&
          [...augmentedNames.values()].some((names) => names.has(name))
        ) {
          chunk.taken.add(name);
        }
        if (module.packageAugmentations.some((node) => contains(node, identifier))) {
          getOrInsert(chunk.blockNames, found.binding.key, () => new Set()).add(name);
        }
        const isType = module.isDeclaration || isTypeReference(module, reference);
        if (!isType) {
          usedByCode.add(found.binding.key);
          rejectJavaScript(found, name, module.file);
          rejectImportedGlobal(found, name, module, identifier);
          rejectLostDirective(found, name, module);
        }
        uses.push({ reference, binding: found.binding, typeOnly: found.typeOnly || isType });
      }
    }
  }

  // Globals that code uses cannot be renamed, so they come before everything else.
  for (const chunk of chunks.values()) {
    const globals = new Map<string, Module>();
    for (const module of chunk.modules) {
      for (const { name } of module.scope.variables.filter(isAmbient)) {
        const { key } = resolveLocal(module, name).binding;
        if (!usedByCode.has(key)) continue;
        if (isShadowed(key, name) || tagName(key, name) !== name) {
          fail(module.file, `"${name}" is a global and cannot be renamed, import it without an alias`);
        }
        const first = getOrInsert(globals, name, () => module);
        if (first !== module) {
          const other = relativePath(sourceRoot, first.file);
          fail(module.file, `"${name}" is also declared in ${other}, export the declaration there and import it here`);
        }
        chunk.names.set(key, name);
        chunk.taken.add(name);
      }
    }
  }

  const publicExports = new Map(Object.keys(entries).map((entry) => [entry, entryExports(entry)]));

  // `tsc` keeps the names of classes and functions, so those that entries export claim theirs first, own names before
  // aliases. Otherwise, which declaration gets a suffix would depend on the order of imports.
  const exportedDeclarations = [...publicExports.values()]
    .flatMap((exports) => [...exports])
    .flatMap(([name, { binding, typeOnly }]) =>
      binding.kind === "local" && !typeOnly && hasRuntimeName(binding.module, binding.name) ? [{ name, binding }] : [],
    );
  for (const { name, binding } of exportedDeclarations) {
    if (name === tagName(binding.key, wantedName(binding))) claim(homeOf(binding), binding, name);
  }
  for (const { binding } of exportedDeclarations) claim(homeOf(binding), binding, wantedName(binding));

  // Other declarations claim their names next, imports take what is left.
  for (const chunk of chunks.values()) {
    for (const module of chunk.modules) {
      const names = module.scope.variables
        .filter((variable) => !isImport(variable))
        .map(({ name, identifiers }) => ({ name, start: identifiers[0].range[0] }));
      const [anonymous] = module.anonymousDefaults;
      if (anonymous) names.push({ name: ANONYMOUS_DEFAULT, start: anonymous.range[0] });
      names.sort((a, b) => a.start - b.start);
      for (const { name } of names) {
        const { binding } = resolveLocal(module, name);
        claim(chunk, binding, wantedName(binding));
      }
    }
  }

  function wantedName(binding: Binding) {
    return binding.name === ANONYMOUS_DEFAULT && binding.kind === "local"
      ? defaultName(binding.module.file)
      : binding.name;
  }

  function addImport(chunk: Chunk, { binding, typeOnly }: Resolution, wanted: string, file: string) {
    claim(chunk, binding, wanted);
    let existing: Resolution;
    if (binding.kind === "external") {
      existing = getOrInsert(chunk.externals, binding.key, () => ({ binding, typeOnly }));
    } else {
      const home = homeOf(binding);
      if (home === chunk) return;
      const imports = getOrInsert(chunk.internals, home, () => new Map());
      if (!typeOnly) noteLoad(chunk, home, file);
      existing = getOrInsert(imports, binding.key, () => ({ binding, typeOnly, file }));
    }
    existing.typeOnly &&= typeOnly;
  }

  for (const chunk of chunks.values()) {
    for (const module of chunk.modules) {
      for (const use of usesOf.get(module)!) {
        const { binding, reference } = use;
        const wanted = binding.kind === "external" ? String(reference.identifier.name) : wantedName(binding);
        addImport(chunk, use, wanted, module.file);
      }
      // Classic JSX uses `React` without naming it. Keep the import as written; `tsc` drops it if unused.
      if (module.hasJsx && module.imports.has("React")) {
        const react = resolveLocal(module, "React");
        addImport(chunk, react, "React", module.file);
        if (chunk.names.get(react.binding.key) !== "React") fail(module.file, 'JSX needs "React", which is renamed');
      }
    }
  }

  /** Exports a name of the chunk under a free name, for `file`. */
  function addExport(chunk: Chunk, resolution: Resolution, file: string) {
    const [entry] = chunk.entries;
    if (entry !== undefined) {
      const { binding } = resolution;
      const source = binding.kind === "external" ? binding.source : relativePath(sourceRoot, binding.module.file);
      const reason = chunk.entries.length > 1 ? " (entries that import each other share a file)" : "";
      fail(
        file,
        `"${wantedName(binding)}" from "${source}" is part of "${entry}.js", but entry "${entry}" does not export it${reason}: ` +
          `export it from ${relativePath(sourceRoot, entries[entry])}, or do not use it here`,
      );
    }
    let name = chunk.names.get(resolution.binding.key)!;
    while (chunk.exports.has(name)) name += "$";
    chunk.exports.set(name, resolution);
  }

  /** The chunk that other files get the binding from. For packages it is `own`, as only that may have "use client". */
  function sourceChunk(binding: Binding, own: Chunk) {
    return binding.kind === "external" ? own : homeOf(binding);
  }

  /** The name under which the binding's source chunk exports it, if it does. */
  function findPublished({ binding, typeOnly }: Resolution, own: Chunk) {
    if (binding.kind === "augmented") return binding.name;
    for (const [name, exported] of sourceChunk(binding, own).exports) {
      if (exported.binding.key === binding.key && (typeOnly || !exported.typeOnly)) return name;
    }
    return undefined;
  }

  /** Whether the declaration has no value in JavaScript. */
  function isTypeOnly(binding: Extract<Binding, { kind: "local" }>) {
    return resolveLocal(binding.module, binding.name).typeOnly || binding.module.isDeclaration;
  }

  /** Makes sure the binding is exported from its source chunk for `file`. This happens before anything is printed. */
  function publish(resolution: Resolution, file: string, own: Chunk) {
    const { binding } = resolution;
    if (findPublished(resolution, own) !== undefined) return;
    const typeOnly = binding.kind === "local" ? isTypeOnly(binding) : resolution.typeOnly;
    addExport(sourceChunk(binding, own), { binding, typeOnly }, file);
  }

  function publishedName(resolution: Resolution, own: Chunk) {
    const name = findPublished(resolution, own);
    if (name === undefined) throw new Error(`${resolution.binding.key} is not published`);
    return name;
  }

  /** Local name for a package's export that the entry passes on as `name`. */
  function exportedImportName(binding: { source: string; name: string }, name: string) {
    if (name !== "default") return toIdentifier(name);
    return binding.name === "default" || binding.name === "*" ? defaultName(binding.source) : binding.name;
  }

  /**
   * A `declare module` block extends an interface only if the file that it names exports it under the
   * original name, itself or from another chunk.
   */
  function publishAugmented(module: Module, { target, names }: Augmentation) {
    const augmented = load(target);
    const home = chunkOf.get(augmented)!;
    for (const name of names) {
      const found = resolveExport(augmented, name);
      if (found?.binding.kind !== "local") continue;
      // Only entries can re-export from other chunks.
      if (!home.entries.length && homeOf(found.binding) !== home) {
        const file = relativePath(sourceRoot, found.binding.module.file);
        fail(module.file, `declare module must name the file that declares "${name}": ${file}`);
      }
      const existing = getOrInsert(home.exports, name, () => {
        home.extended.add(name);
        return found;
      });
      if (existing.binding.key !== found.binding.key) {
        fail(module.file, `cannot extend "${name}": "${home.name}.js" exports something else with this name`);
      }
    }
  }

  /**
   * Exports the types that the chunk's modules export, even if no other chunk mentions them: declarations
   * may need them for inferred types. Entries are left out, because users would see these types.
   */
  function publishTypes(chunk: Chunk) {
    // `export type *` in an entry would pass them on to users, too.
    if (chunk.entries.length || chunk.modules.some((module) => augmentedNames.has(module))) return;
    const published = new Set([...chunk.exports.values()].map(({ binding }) => binding.key));
    for (const module of chunk.modules) {
      for (const exported of module.exports.values()) {
        if (!("local" in exported) || !module.scope.set.get(exported.local)?.isTypeVariable) continue;
        const { binding } = resolveLocal(module, exported.local);
        if (binding.kind !== "local" || binding.module !== module || published.has(binding.key)) continue;
        published.add(binding.key);
        addExport(chunk, { binding, typeOnly: true }, module.file);
      }
    }
  }

  for (const [entry, facade] of entryFacades) facade.exports = publicExports.get(entry)!;
  for (const chunk of chunks.values()) {
    const [entry] = chunk.entries;
    if (entry === undefined) continue;
    chunk.exports = publicExports.get(entry)!;
    for (const [name, resolution] of chunk.exports) {
      const { binding, typeOnly } = resolution;
      if (binding.kind === "external") addImport(chunk, resolution, exportedImportName(binding, name), entries[entry]);
      else if (!typeOnly) noteLoad(chunk, homeOf(binding), entries[entry]);
    }
  }

  for (const chunk of chunks.values()) {
    for (const module of chunk.modules) {
      for (const augmentation of module.augmentations) publishAugmented(module, augmentation);
    }
  }
  for (const chunk of chunks.values()) {
    for (const imports of chunk.internals.values()) {
      for (const resolution of imports.values()) publish(resolution, resolution.file, chunk);
    }
    const [entry] = chunk.entries;
    if (entry === undefined) continue;
    for (const resolution of chunk.exports.values()) publish(resolution, entries[entry], chunk);
  }

  for (const [entry, { exports }] of entryFacades) {
    for (const resolution of exports.values()) publish(resolution, entries[entry], entryChunk(entry));
  }

  /** `export type *` must not pass on names that the entry does not export. */
  function rejectOpenModules(entry: string) {
    const output = entryOutput(entry);
    for (const module of findOpenModules(entry)) {
      const home = chunkOf.get(module)!;
      if (home === output) continue;
      const names = [...home.exports.keys()].filter((name) => name !== "default" && !home.extended.has(name));
      const added = names.filter((name) => !output.exports.has(name));
      if (!added.length) continue;
      const file = relativePath(sourceRoot, module.file);
      fail(
        entries[entry],
        `"export *" from ${file}, which "declare module" extends, would also export ${added.join(", ")} from ` +
          `"${home.name}.js": list the names that the entry exports instead`,
      );
    }
  }
  Object.keys(entries).forEach(rejectOpenModules);

  chunks.forEach(publishTypes);

  // Splitting by folder can make chunks import each other even when their modules do not, and code that
  // runs on load would then see uninitialized bindings. Type-only cycles are erased, so they are fine.
  function rejectCycles() {
    const done = new Set<Chunk>();
    const visit = (chunk: Chunk, trail: { chunk: Chunk; file: string }[]) => {
      const start = trail.findIndex((step) => step.chunk === chunk);
      if (start >= 0) {
        const cycle = trail.slice(start);
        const steps = cycle.map((step, i) => {
          const next = cycle[(i + 1) % cycle.length].chunk;
          return `  ${step.chunk.name} -> ${next.name} (${relativePath(sourceRoot, step.file)})`;
        });
        throw new Error(`chunks import each other:\n${steps.join("\n")}`);
      }
      if (done.has(chunk)) return;
      for (const [home, file] of chunk.loads) visit(home, [...trail, { chunk, file }]);
      done.add(chunk);
    };
    for (const chunk of chunks.values()) visit(chunk, []);
  }
  rejectCycles();

  function renameEdit(module: Module, identifier: Node, original: string, name: string): Edit {
    // The range of an annotated identifier includes its type.
    const start = identifier.range[0];
    const end = start + original.length;
    let parent = module.parents.get(identifier);
    // `{ a = 1 }` in a pattern wraps the identifier once more.
    if (parent?.type === "AssignmentPattern" && parent.left === identifier) parent = module.parents.get(parent);
    const shorthand = parent?.type === "Property" && parent.shorthand && parent.range[0] === start;
    return { start, end, text: shorthand ? `${original}: ${name}` : name };
  }

  /** Licenses above statements that are not printed. */
  function removedLicenses(module: Module) {
    return module.licenses.flatMap(({ start, end }) => {
      const next = module.body.find((node) => node.range[1] > start);
      return next && isRemoved(next) && end <= next.range[0] ? [module.text.slice(start, end)] : [];
    });
  }

  function hasJsx(chunk: Chunk) {
    return chunk.modules.some((module) => module.hasJsx);
  }

  /**
   * Whether the statement would continue the one printed before it. In the source, something that is not printed
   * stood between them, or they come from different modules.
   */
  function needsSemicolon(chunk: Chunk, module: Module, node: Node) {
    if (node.type !== "ExpressionStatement" || !/[([`+\-/<]/.test(module.text[node.range[0]])) return false;
    const index = module.body.indexOf(node);
    if (index > 0 && !isRemoved(module.body[index - 1])) return false;

    const earlier = chunk.modules.slice(0, chunk.modules.indexOf(module));
    const candidates = [...earlier, { text: module.text, body: module.body.slice(0, index) }];
    for (const { text, body } of candidates.reverse()) {
      const previous = body.findLast((other) => !isRemoved(other));
      if (previous) return text[previous.range[1] - 1] !== ";";
    }
    return false;
  }

  function printModule(chunk: Chunk, module: Module) {
    const { text } = module;
    const edits: Edit[] = [];

    function rename(identifier: Node, original: string, { key }: Binding) {
      const name = chunk.names.get(key)!;
      if (name !== original) edits.push(renameEdit(module, identifier, original, name));
    }

    for (const { reference, binding } of usesOf.get(module)!) {
      const { identifier } = reference;
      const original = String(identifier.name);
      rename(identifier, original, binding);
      const closing = module.closingTags.get(identifier);
      if (closing) rename(closing, original, binding);
    }

    for (const variable of module.scope.variables) {
      if (isImport(variable)) continue;
      const { binding } = resolveLocal(module, variable.name);
      for (const identifier of variable.identifiers) rename(identifier, variable.name, binding);
    }

    if (hasJsx(chunk)) {
      if (module.hasTypeAssertion)
        fail(module.file, 'type assertions like "<T>value" clash with JSX, use "value as T"');
      for (const end of module.bareTypeParameters) edits.push({ start: end, end, text: "," });
    }

    let previousEnd = 0;
    for (const node of module.body) {
      const [start, end] = node.range;
      if (isRemoved(node)) {
        // Leading comments go with the statement.
        // What follows on the same line needs a new one, in case the statement before has no semicolon.
        const [rest] = text.slice(end).split("\n", 1);
        edits.push({ start: previousEnd, end, text: rest.trim() ? "\n" : "" });
      } else if (node.type === "ExportDefaultDeclaration" && printedDefaults.has(node)) {
        const { declaration } = node;
        const name = chunk.names.get(resolveLocal(module, ANONYMOUS_DEFAULT).binding.key)!;
        const declarationStart = declaration.range[0];
        if (["FunctionDeclaration", "TSDeclareFunction", "ClassDeclaration"].includes(declaration.type)) {
          const keyword = text.slice(declarationStart).match(/^(async\s+)?function\s*\*?|^(abstract\s+)?class/);
          if (!keyword) fail(module.file, "unsupported default export");
          const nameStart = declarationStart + keyword[0].trimEnd().length;
          edits.push(
            // In `.d.ts` files, `export` is enough to declare a value.
            { start, end: declarationStart, text: module.isDeclaration ? "declare " : "" },
            { start: nameStart, end: nameStart, text: ` ${name}` },
          );
        } else {
          const expressionStart = start + text.slice(start, end).match(/^export\s+default\s*/)![0].length;
          edits.push({ start, end: expressionStart, text: `const ${name} = ` });
        }
      } else if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") {
        const declaration = node.declaration!;
        // In `.d.ts` files, `export` is enough to declare a value.
        const isBare = module.isDeclaration && !("declare" in declaration && declaration.declare);
        const isValue = !["TSInterfaceDeclaration", "TSTypeAliasDeclaration"].includes(declaration.type);
        edits.push({ start, end: declaration.range[0], text: isBare && isValue ? "declare " : "" });
      } else if (needsSemicolon(chunk, module, node)) {
        edits.push({ start, end: start, text: ";" });
      }
      previousEnd = end;
    }

    for (const { node, target } of module.augmentations) {
      const [start, end] = node.id.range;
      edits.push({ start, end, text: JSON.stringify(relativeImport(chunk.name, chunkOf.get(load(target))!.name)) });
    }

    return applyEdits(text, edits).trim();
  }

  function printExternals(chunk: Chunk, startFiles: string[]) {
    // `tsc` would drop `import type {}` from the declarations, and users would not get the types it adds.
    const lines = [...new Set(chunk.modules.flatMap((module) => module.typeImports))].map(
      (source): [string, string] => [source, `export type {} from "${source}";`],
    );
    const sources = new Map<string, Specifier[]>();
    for (const { binding, typeOnly } of chunk.externals.values()) {
      if (binding.kind !== "external") continue;
      const { source, name } = binding;
      const local = chunk.names.get(binding.key)!;
      const named = getOrInsert(sources, source, () => []);
      const type = typeOnly ? "type " : "";
      if (name === "*") lines.push([source, `import ${type}* as ${local} from "${source}";`]);
      else if (name === "default") lines.push([source, `import ${type}${local} from "${source}";`]);
      else named.push({ name, alias: local, typeOnly });
    }
    for (const [source, named] of sources) if (named.length) lines.push([source, printFrom("import", named, source)]);

    return sortByLoad(lines, startFiles);
  }

  /** Files of the chunk to start from to follow its imports in the order of the source: those that import the rest. */
  function findStartFiles({ modules }: Chunk) {
    if (modules.length === 1) return [modules[0].file];
    const seen = new Set<Module>();
    const starts: string[] = [];
    // Modules come after what they import, so the last one is never imported by another, except in a cycle.
    for (const module of modules.filter((other) => runBy.has(other)).reverse()) {
      if (seen.has(module)) continue;
      starts.unshift(module.file);
      collectModules([module.file], false, (other) => seen.has(other)).forEach((other) => seen.add(other));
    }
    // Modules that no entry runs are printed, too, and can load other chunks.
    return [...starts, ...modules.map(({ file }) => file)];
  }

  /**
   * Sorts lines that import or re-export from packages or other chunks, so that those run in the order in which the
   * given modules load them in the source.
   */
  function sortByLoad<K extends string | Chunk, T>(lines: [K, T][], files: string[]) {
    // Following the imports is slow with many chunks.
    if (lines.length < 2) return lines.map(([, line]) => line);
    const seen = new Set<string>();
    const reached = new Set<string | Chunk>();
    // In the order in which they are reached, not in which they run: a chunk loads those that it needs itself, and
    // importing one of them first could run it too early.
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const module = load(file);
      if (module.hasCode) reached.add(chunkOf.get(module)!);
      for (const { source, file: target } of module.loads) {
        if (target) walk(target);
        else reached.add(source);
      }
    };
    files.forEach(walk);
    const positions = new Map([...reached].map((key, index) => [key, index]));
    // What is only imported for types loads nothing, and can be anywhere.
    const position = (key: K) => positions.get(key) ?? positions.size;
    return lines.sort(([a], [b]) => position(a) - position(b)).map(([, line]) => line);
  }

  /** Prints the exports of a file that are in other chunks. Those from packages are in the entry's own chunk, `own`. */
  function printReExports(file: string, exports: Iterable<[string, Resolution]>, own: Chunk): [Chunk, string][] {
    const homes = new Map<Chunk, Specifier[]>();
    for (const [name, resolution] of exports) {
      const { binding, typeOnly } = resolution;
      const specifiers = getOrInsert(homes, sourceChunk(binding, own), () => []);
      specifiers.push({ name: publishedName(resolution, own), alias: name, typeOnly });
    }
    return [...homes].map(([home, names]) => [home, printFrom("export", names, relativeImport(file, home.name))]);
  }

  function printChunk(chunk: Chunk, bodies: string[]) {
    const lines: [Chunk, string][] = [];
    for (const [home, imports] of chunk.internals) {
      const names = [...imports.values()].map((resolution) => ({
        name: publishedName(resolution, chunk),
        alias: chunk.names.get(resolution.binding.key)!,
        typeOnly: resolution.typeOnly,
      }));
      lines.push([home, printFrom("import", names, relativeImport(chunk.name, home.name))]);
    }

    const own: Specifier[] = [];
    const others: [string, Resolution][] = [];
    for (const [name, resolution] of chunk.exports) {
      const { binding, typeOnly } = resolution;
      if (sourceChunk(binding, chunk) === chunk) {
        own.push({ name: chunk.names.get(binding.key)!, alias: name, typeOnly });
      } else others.push([name, resolution]);
    }

    const tail = own.length ? [`export { ${own.map(printSpecifier).join(", ")} };`] : [];
    // Without any import or export, the file would be a script.
    if (!chunk.exports.size) tail.push("export {};");
    const [entry] = chunk.entries;
    if (entry !== undefined) {
      // These load chunks as well, so they have to be sorted together with the imports.
      lines.push(...printReExports(entry, others, chunk));
      tail.push(...printOpenExports(entry));
    }
    const startFiles = findStartFiles(chunk);
    const head = [...printExternals(chunk, startFiles), ...sortByLoad(lines, startFiles)].join("\n");
    const directive = chunk.client ? '"use client";' : "";
    const licenses = new Set(chunk.modules.flatMap(removedLicenses));
    // TypeScript ignores them below any code, including directives.
    const references = [...new Set(chunk.modules.flatMap((module) => module.referenceComments))].join("\n");
    return `${[...licenses, references, directive, head, ...bodies, tail.join("\n")].filter(Boolean).join("\n\n")}\n`;
  }

  // Modules that only re-export leave nothing behind, and nothing imports from their chunk.
  function isEmpty(chunk: Chunk, bodies: string[]) {
    return (
      !chunk.entries.length &&
      !chunk.modules.some((module) => module.typeImports.length || module.referenceComments.length) &&
      !bodies.length
    );
  }

  const files = new Map<string, FlattenedFile>();
  for (const chunk of chunks.values()) {
    const bodies = chunk.modules.map((module) => printModule(chunk, module)).filter(Boolean);
    if (isEmpty(chunk, bodies)) continue;
    files.set(chunk.name, { text: printChunk(chunk, bodies), hasJsx: hasJsx(chunk) });
  }

  // A `declare module` block cannot extend a chunk that is not written.
  for (const module of modules.values()) {
    for (const { node, target } of module.augmentations) {
      const augmented = load(target);
      if (files.has(chunkOf.get(augmented)!.name)) continue;
      const file = relativePath(sourceRoot, augmented.file);
      fail(
        module.file,
        `declare module ${module.text.slice(...node.id.range)}: ${file} declares nothing itself, name a file that does`,
      );
    }
  }

  for (const [entry, { exports }] of entryFacades) {
    const lines = sortByLoad(printReExports(entry, exports, entryChunk(entry)), [entries[entry]]);
    const text = [...lines, ...printOpenExports(entry)].join("\n") || "export {};";
    // Entries that share a chunk are either all client code or none is. Some names can come from unmarked chunks.
    const directive = entryChunk(entry).client ? '"use client";\n\n' : "";
    files.set(entry, { text: `${directive}${text}\n`, hasJsx: false });
  }

  const packages = new Map<string, string>();
  for (const module of modules.values()) for (const source of module.packages) packages.set(source, module.file);
  return { files, packages };
}
