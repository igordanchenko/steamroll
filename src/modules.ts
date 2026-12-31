import fs from "node:fs";
import path from "node:path";

import { analyze, DefinitionType, ScopeType } from "@typescript-eslint/scope-manager";
import type { Reference, Scope, Variable } from "@typescript-eslint/scope-manager";
import type { TSESTree } from "@typescript-eslint/types";
import { parseSync, visitorKeys } from "oxc-parser";

export type Node = TSESTree.Node;

/** `file` is set for the library's own modules, and missing for packages. */
export type Source = { source: string; file?: string };

/** An import or re-export of `name` from `source`; `*` stands for the whole namespace, only of a package. */
export type ImportedName = Source & { name: string; typeOnly: boolean };

export type ExportedName = { local: string; typeOnly: boolean } | ImportedName;

/** A `declare module "./relative.js"` block. */
export type Augmentation = { node: TSESTree.TSModuleDeclaration; target: string; names: Set<string> };

export type Module = {
  /** Absolute path, which also identifies the module. */
  file: string;
  /** Set for `.d.ts` files, which describe code that is somewhere else, if it exists at all. */
  isDeclaration: boolean;
  /** Source text, which the output edits by position. */
  text: string;
  /** Top-level statements. */
  body: TSESTree.ProgramStatement[];
  /** Scope of the module itself, below the global one. */
  scope: Scope;
  /** All references in the module, in source order. */
  references: Reference[];
  /** Positions of `/*! license *\/` comments. */
  licenses: { start: number; end: number }[];
  /** Nodes mapped to their parents, as the AST has no links upward. */
  parents: Map<Node, Node>;
  /** First names of opening tags mapped to those of closing tags, which are not references of their own. */
  closingTags: Map<Node, Node>;
  /** Set when the module has JSX elements or fragments, which make its chunk a `.tsx` file. */
  hasJsx: boolean;
  /** Ends of type parameters in `<T>() => {}`, which needs a comma next to JSX: `<T,>() => {}`. */
  bareTypeParameters: number[];
  /** Set when the module has a type assertion `<T>value`, which is not possible next to JSX. */
  hasTypeAssertion: boolean;
  /** Set when the module starts with "use client". */
  hasClientDirective: boolean;
  /** Set when the module does something at run time, other than passing on exports of other modules. */
  hasCode: boolean;
  /** Files this module depends on, in source order. */
  dependencies: string[];
  /** Files and packages that are loaded at run time, not only for types, in source order. */
  loads: Source[];
  /** Packages that the module imports, also only for types. */
  packages: Set<string>;
  /** Local names of imports mapped to where they come from. */
  imports: Map<string, ImportedName>;
  /** Packages imported without names for the types that they add: `import type {} from "pkg"`. */
  typeImports: string[];
  /** `/// <reference>` comments above all code, which load types for the whole program. */
  referenceComments: string[];
  /** Exported names mapped to local names or to re-exports, without those of `export *`. */
  exports: Map<string, ExportedName>;
  /** Modules passed on with `export *` or `export type *`, in source order. */
  stars: { file: string; typeOnly: boolean }[];
  /** `declare module "./relative.js"` blocks, which extend other modules of the library. */
  augmentations: Augmentation[];
  /** `declare module "pkg"` blocks. */
  packageAugmentations: Node[];
  /**
   * Default exports that need a name: declarations or expressions without one, or a copy of a variable. There is
   * more than one if a function has overloads.
   */
  anonymousDefaults: TSESTree.ExportDefaultDeclaration[];
};

/** Local name of such a default export; not a valid identifier, so it cannot clash. */
export const ANONYMOUS_DEFAULT = "*default*";

const DECLARATIONS = new Set([
  "FunctionDeclaration",
  "TSDeclareFunction",
  "ClassDeclaration",
  "VariableDeclaration",
  "TSInterfaceDeclaration",
  "TSTypeAliasDeclaration",
  "TSEnumDeclaration",
]);

/** Normalized names of the files in folders, kept for one build so that each folder is read once. */
export type FolderNames = Map<string, Set<string>>;

export function getOrInsert<K, V>(map: Map<K, V>, key: K, create: () => V) {
  if (!map.has(key)) map.set(key, create());
  return map.get(key)!;
}

export function fail(file: string, message: string): never {
  throw new Error(`${file}: ${message}`);
}

export function isRelative(source: string) {
  return /^\.\.?(\/|$)/.test(source);
}

/**
 * On file systems that ignore case, one file can be found under several names, and would be loaded once for each.
 * Returns the first name on the way from the folder to the file that is written differently on disk.
 */
export function findWrongCase(folder: string, file: string, folderNames: FolderNames) {
  let parent = folder;
  for (const name of path.relative(folder, file).split(path.sep)) {
    if (name !== "..") {
      const current = parent;
      // Accents can also be stored in two ways, which does not matter here.
      const names = getOrInsert(
        folderNames,
        current,
        () => new Set(fs.readdirSync(current).map((other) => other.normalize())),
      );
      const wanted = name.normalize();
      if (!names.has(wanted)) {
        const actual = [...names].find((other) => other.toLowerCase() === wanted.toLowerCase());
        if (actual !== undefined) return { name, actual };
      }
    }
    parent = path.join(parent, name);
  }
  return undefined;
}

/** The files that a path without an extension can stand for, in order of preference. */
function withExtensions(name: string) {
  return [".ts", ".tsx", ".d.ts"].map((extension) => name + extension);
}

export function isFile(file: string) {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

function resolveFile(from: string, source: string, folderNames: FolderNames) {
  const target = path.resolve(path.dirname(from), source);
  const stem = target.replace(/\.jsx?$/, "");
  // `.`, `..` and `./lib/` can only be folders, even with a file `lib.ts` next to them.
  const isFolder = /(^|\/)\.{0,2}$/.test(source);
  const files = [
    ...(stem !== target ? withExtensions(stem) : []),
    ...(/\.tsx?$/.test(target) ? [target] : []),
    ...withExtensions(target),
  ];
  const candidates = [...(isFolder ? [] : files), ...withExtensions(path.join(target, "index"))];
  const found = candidates.find(isFile);
  if (!found) fail(from, `cannot resolve "${source}"`);
  const wrong = findWrongCase(path.dirname(from), found, folderNames);
  if (wrong) fail(from, `cannot resolve "${source}": "${wrong.name}" is named "${wrong.actual}"`);
  return found;
}

function isDeclarationFile(file: string) {
  return file.endsWith(".d.ts");
}

function specifierName(node: TSESTree.Identifier | TSESTree.StringLiteral) {
  return node.type === "Identifier" ? node.name : node.value;
}

/** Runs for every node of every file, so it creates no arrays. */
function forEachChild(node: Node, callback: (child: Node) => void) {
  const children = node as unknown as Record<string, Node | null | undefined | (Node | null)[]>;
  for (const key of visitorKeys[node.type]) {
    const value = children[key];
    if (Array.isArray(value)) {
      for (const child of value) if (child) callback(child);
    } else if (value) callback(value);
  }
}

/** `A` in `<A.B.C>`. */
function firstTagName(name: TSESTree.JSXTagNameExpression) {
  while (name.type === "JSXMemberExpression") name = name.object;
  return name;
}

/** Whether the node is `import.meta.env`, except in `import.meta.env?.DEV`, which is safe where `env` does not exist. */
function needsMetaEnv(node: TSESTree.MemberExpression, parent: Node | undefined) {
  if (node.object.type !== "MetaProperty" || node.property.type !== "Identifier" || node.property.name !== "env") {
    return false;
  }
  return !(parent?.type === "MemberExpression" && parent.object === node && parent.optional);
}

/** Whether the statement is more than types, and imports or exports of other modules. */
function isCode(node: Node): boolean {
  switch (node.type) {
    case "ExportNamedDeclaration":
      return node.declaration !== null && isCode(node.declaration);
    case "ExportDefaultDeclaration":
      return node.declaration.type !== "Identifier" && isCode(node.declaration);
    case "ExpressionStatement":
      return !node.directive;
    case "VariableDeclaration":
    case "ClassDeclaration":
    case "TSEnumDeclaration":
      return !node.declare;
    case "ExportAllDeclaration":
    case "EmptyStatement":
    case "ImportDeclaration":
    case "TSDeclareFunction":
    case "TSInterfaceDeclaration":
    case "TSModuleDeclaration":
    case "TSTypeAliasDeclaration":
      return false;
    default:
      return true;
  }
}

/** `Button.displayName = "Button"` only matters to those who use the component. */
function isDisplayName({ expression }: TSESTree.ExpressionStatement) {
  return (
    expression.type === "AssignmentExpression" &&
    expression.left.type === "MemberExpression" &&
    expression.left.property.type === "Identifier" &&
    expression.left.property.name === "displayName"
  );
}

export function contains(node: Node, other: Node) {
  return node.range[0] <= other.range[0] && other.range[1] <= node.range[1];
}

export function isClientDirective(node: Node) {
  return node.type === "ExpressionStatement" && node.directive === "use client";
}

export function isImport(variable: Variable) {
  return variable.defs.some((def) => def.type === DefinitionType.ImportBinding);
}

/**
 * Whether the reference is only for types, so that `tsc` drops it. That includes values named inside types:
 * `typeof value` and `{ [key]: string }`.
 */
export function isTypeReference({ parents }: Module, reference: Reference) {
  // References in `export { name }` can be both.
  if (!reference.isValueReference) return true;
  for (let node = parents.get(reference.identifier); node; node = parents.get(node)) {
    if (["TSTypeQuery", "TSTypeLiteral", "TSInterfaceDeclaration"].includes(node.type)) return true;
  }
  return false;
}

/**
 * The variable behind a reference, or undefined if there is none in the file. Names from `infer` only exist in their own
 * constraint and in the true branch of a conditional type, but scope analysis also finds them in the rest of the
 * condition, where TypeScript uses outer types.
 */
export function resolveVariable({ identifier, resolved }: Reference) {
  if (!resolved) return undefined;
  for (let scope: Scope | null = resolved.scope; scope; scope = scope.upper) {
    const variable = scope.set.get(resolved.name);
    if (!variable || (variable !== resolved && !variable.isTypeVariable)) continue;
    if (scope.type !== ScopeType.conditionalType || contains(scope.block.trueType, identifier)) return variable;
    if (variable.defs.some(({ node }) => contains(node, identifier))) return variable;
  }
  return undefined;
}

/** Whether the variable stands for a global: its value is only declared, as in `declare const DEV: boolean`. */
export function isAmbient(variable: Variable) {
  const values = variable.defs.filter((def) => def.isVariableDefinition);
  return (
    values.length > 0 &&
    values.every((def) => {
      const node = def.type === DefinitionType.Variable ? def.parent : def.node;
      return "declare" in node && node.declare;
    })
  );
}

/** Whether the node is in code that `tsc` drops, such as `declare class` or an abstract member. */
export function isInAmbientCode({ parents }: Module, node: Node) {
  for (let parent = parents.get(node); parent; parent = parents.get(parent)) {
    if (("declare" in parent && parent.declare) || parent.type.startsWith("TSAbstract")) return true;
  }
  return false;
}

/** Whether an expression without a name of its own gets that of the variable it is assigned to. */
function isNamedByVariable(node: Node): boolean {
  switch (node.type) {
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
    case "TSTypeAssertion":
      return isNamedByVariable(node.expression);
    case "ArrowFunctionExpression":
      return true;
    case "ClassDeclaration":
    case "ClassExpression":
    case "FunctionDeclaration":
    case "FunctionExpression":
      return !node.id;
    default:
      return false;
  }
}

/** Whether the local name is that of a class or function, which can read it at run time as `name`. */
export function hasRuntimeName(module: Module, local: string) {
  if (local === ANONYMOUS_DEFAULT) {
    return module.anonymousDefaults.some(({ declaration }) => isNamedByVariable(declaration));
  }
  return module.scope.set.get(local)!.defs.some(({ type, node }) => {
    if (type === DefinitionType.ClassName || type === DefinitionType.FunctionName) return true;
    if (type !== DefinitionType.Variable) return false;
    return node.id.type === "Identifier" && node.init !== null && isNamedByVariable(node.init);
  });
}

export function parseModule(file: string, folderNames: FolderNames): Module {
  const text = fs.readFileSync(file, "utf8");
  // Parenthesized expressions are not part of ESTree, and scope analysis would skip their contents.
  const parsed = parseSync(file, text, { range: true, preserveParens: false, sourceType: "module", astType: "ts" });
  if (parsed.errors.length) fail(file, parsed.errors.map((error) => error.message).join("; "));

  const program = parsed.program as unknown as TSESTree.Program;
  // They apply to a whole file, but the output file may contain other modules.
  const start = program.body[0]?.range[0] ?? text.length;
  const pragma = parsed.comments.find(({ end, value }) => end <= start && /@jsx\w*\s/.test(value));
  if (pragma) fail(file, `"${pragma.value.match(/@jsx\w*/)![0]}" comments are not supported, use tsconfig.json`);

  if (text.startsWith("#!")) {
    fail(file, 'command-line scripts ("#!") are not supported, only entries from package.json "exports"');
  }

  // Only count above all code. Printed separately, or they would be removed with an import, or end up below those of
  // the chunk.
  const referenceComments = parsed.comments
    .filter(({ type, end, value }) => type === "Line" && end <= start && /^\/\s*<reference\s/.test(value))
    .map(({ value }) => `//${value.trimEnd()}`);
  for (const comment of referenceComments) {
    // Relative paths would have to be adjusted.
    if (/\s(types|lib)\s*=\s*["'](?!\.)/.test(comment) && !/\s(path|no-default-lib)\s*=/.test(comment)) continue;
    fail(file, `"${comment}" is not supported, only "types" with the name of a package, and "lib"`);
  }

  // Only counts above all code, but comments further down get there if the imports before them are removed.
  if (parsed.comments.some(({ type, value }) => type === "Line" && /^\/?\s*@ts-nocheck(?=[\s:]|$)/i.test(value))) {
    fail(file, '"@ts-nocheck" comments are not supported, use "@ts-expect-error" where it is needed');
  }

  const manager = analyze(program, { sourceType: "module", lib: [], jsxPragma: null });
  const scope = manager.globalScope!.childScopes[0];

  const isDeclaration = isDeclarationFile(file);
  const module: Module = {
    file,
    isDeclaration,
    text,
    body: program.body,
    scope,
    references: manager.scopes
      .flatMap(({ references }) => references)
      .sort((a, b) => a.identifier.range[0] - b.identifier.range[0]),
    licenses: parsed.comments.filter(({ value }) => value.startsWith("!")),
    parents: new Map(),
    closingTags: new Map(),
    hasJsx: false,
    bareTypeParameters: [],
    hasTypeAssertion: false,
    hasClientDirective: program.body.some(isClientDirective),
    hasCode: !isDeclaration && program.body.some(isCode),
    dependencies: [],
    loads: [],
    packages: new Set(),
    imports: new Map(),
    typeImports: [],
    referenceComments,
    exports: new Map(),
    stars: [],
    augmentations: [],
    packageAugmentations: [],
    anonymousDefaults: [],
  };

  /** Records what the module depends on. Nothing is loaded if either side is a `.d.ts` file, as those never run. */
  function dependOn(source: string, typeOnly: boolean): Source {
    typeOnly ||= isDeclaration;
    if (!isRelative(source)) {
      module.packages.add(source);
      if (!typeOnly) module.loads.push({ source });
      return { source };
    }
    const target = resolveFile(file, source, folderNames);
    module.dependencies.push(target);
    if (!typeOnly && !isDeclarationFile(target)) module.loads.push({ source, file: target });
    return { source, file: target };
  }

  /**
   * An import without names is only there for side effects, which could run too late or not at all, as files are merged
   * and names are imported from where they are declared. Imports of types from packages are fine.
   */
  function addUnnamedImport(source: string, typeOnly: boolean) {
    if (isRelative(source) || !(typeOnly || isDeclaration)) {
      fail(file, `imports without names are not supported: "${source}"`);
    }
    module.typeImports.push(source);
  }

  /** Whether an imported name is used only in types; `tsc` drops such imports even without `type`. */
  function isTypeSpecifier(node: TSESTree.ImportClause) {
    if (node.type === "ImportSpecifier" && node.importKind === "type") return true;
    return scope.set.get(node.local.name)!.references.every((reference) => isTypeReference(module, reference));
  }

  /**
   * Whether the variable can get another value after `export default` has run. The export keeps the value from that
   * moment, unlike `export { name as default }`.
   */
  function changesAfter(node: TSESTree.ExportDefaultDeclaration, name: string) {
    const writes = scope.set.get(name)?.references.filter((reference) => reference.isWrite()) ?? [];
    return writes.some(({ init, identifier }) => !init || identifier.range[0] > node.range[1]);
  }

  function visit(node: Node) {
    if (node.type === "ImportExpression") fail(file, "dynamic import() is not supported");
    if (node.type === "TSImportType") {
      if (isRelative(node.source.value)) fail(file, `import("${node.source.value}") types are not supported`);
      module.packages.add(node.source.value);
    }
    if (node.type === "MemberExpression" && needsMetaEnv(node, module.parents.get(node))) {
      fail(file, '"import.meta.env" exists only in Vite, use "import.meta.env?." or "process.env.NODE_ENV"');
    }
    if (node.type === "TSTypeAssertion") module.hasTypeAssertion = true;
    if (node.type === "ArrowFunctionExpression" && node.typeParameters?.params.length === 1) {
      const [parameter] = node.typeParameters.params;
      const end = parameter.range[1];
      const hasComma = text.slice(end, node.typeParameters.range[1]).includes(",");
      if (!parameter.constraint && !hasComma) module.bareTypeParameters.push(end);
    }
    if (node.type === "JSXElement" || node.type === "JSXFragment") module.hasJsx = true;
    if (node.type === "JSXElement" && node.closingElement) {
      module.closingTags.set(firstTagName(node.openingElement.name), firstTagName(node.closingElement.name));
    }
    forEachChild(node, (child) => {
      module.parents.set(child, node);
      visit(child);
    });
  }

  /** The output has no file that the namespace could refer to. */
  function rejectNamespace(statement: string, source: string): never {
    fail(file, `${statement} from "${source}" is only supported for packages, use the names of the exports`);
  }

  function visitDeclaration(node: Node) {
    if (node.type === "TSModuleDeclaration") {
      if (node.kind === "global") return;
      if (node.id.type !== "Literal") fail(file, "namespaces are not supported");
      const source = node.id.value;
      if (!isRelative(source)) {
        module.packageAugmentations.push(node);
        return;
      }
      const names = new Set(manager.acquire(node)?.set.keys());
      module.augmentations.push({ node, target: resolveFile(file, source, folderNames), names });
    } else if (!DECLARATIONS.has(node.type) && node.type !== "EmptyStatement") {
      const line = text.slice(0, node.range[0]).split("\n").length;
      fail(file, `unsupported top-level code on line ${line}, only imports, exports and declarations can stand there`);
    }
  }

  visit(program);

  for (const node of program.body) {
    if ("attributes" in node && node.attributes.length) {
      fail(file, `import attributes are not supported: ${text.slice(...node.source!.range)} with { ... }`);
    }
    switch (node.type) {
      case "ImportDeclaration": {
        const { specifiers } = node;
        if (node.phase) fail(file, `import ${node.phase} from "${node.source.value}" is not supported`);
        const typeImport = node.importKind === "type";
        if (!specifiers.length) addUnnamedImport(node.source.value, typeImport);
        const from = dependOn(node.source.value, typeImport || specifiers.every(isTypeSpecifier));
        for (const specifier of specifiers) {
          let name = "default";
          if (specifier.type === "ImportNamespaceSpecifier") {
            if (from.file) rejectNamespace(`import * as ${specifier.local.name}`, node.source.value);
            name = "*";
          } else if (specifier.type === "ImportSpecifier") name = specifierName(specifier.imported);
          const typeOnly = typeImport || (specifier.type === "ImportSpecifier" && specifier.importKind === "type");
          module.imports.set(specifier.local.name, { ...from, name, typeOnly });
        }
        break;
      }
      case "ExportAllDeclaration": {
        const source = node.source.value;
        const typeOnly = node.exportKind === "type";
        if (!isRelative(source)) fail(file, `export * from "${source}" is not supported`);
        if (node.exported) rejectNamespace(`export * as ${specifierName(node.exported)}`, source);
        const from = dependOn(source, typeOnly);
        module.stars.push({ file: from.file!, typeOnly });
        break;
      }
      case "ExportNamedDeclaration": {
        const typeExport = node.exportKind === "type";
        if (node.source && !node.specifiers.length) addUnnamedImport(node.source.value, typeExport);
        const from =
          node.source &&
          dependOn(node.source.value, typeExport || node.specifiers.every(({ exportKind }) => exportKind === "type"));
        for (const specifier of node.specifiers) {
          const name = specifierName(specifier.local);
          const typeOnly = typeExport || specifier.exportKind === "type";
          const exported = from ? { ...from, name, typeOnly } : { local: name, typeOnly };
          module.exports.set(specifierName(specifier.exported), exported);
        }
        if (node.declaration) {
          visitDeclaration(node.declaration);
          for (const variable of manager.getDeclaredVariables(node.declaration)) {
            // Parameters and the inner name of a class are in scopes of their own.
            if (variable.scope !== scope) continue;
            module.exports.set(variable.name, { local: variable.name, typeOnly: false });
          }
        }
        break;
      }
      case "ExportDefaultDeclaration": {
        const { declaration } = node;
        let local = ANONYMOUS_DEFAULT;
        if (declaration.type === "Identifier" && !changesAfter(node, declaration.name)) local = declaration.name;
        else if ("id" in declaration && declaration.id?.type === "Identifier" && DECLARATIONS.has(declaration.type)) {
          local = declaration.id.name;
        } else module.anonymousDefaults.push(node);
        module.exports.set("default", { local, typeOnly: false });
        break;
      }
      case "ExpressionStatement":
        // They apply to a whole file, but the output file may contain other modules.
        if (node.directive && !["use client", "use strict"].includes(node.directive)) {
          fail(
            file,
            `"${node.directive}" is not supported at the top of a file, move it into the functions that need it`,
          );
        }
        if (!node.directive && !isDisplayName(node)) visitDeclaration(node);
        break;
      default:
        visitDeclaration(node);
    }
  }

  // TypeScript allows this if one is a type and the other a value, and exports both.
  for (const exported of module.exports.values()) {
    if (!("local" in exported) || !module.imports.has(exported.local)) continue;
    if (scope.set.get(exported.local)!.defs.every((def) => def.type === DefinitionType.ImportBinding)) continue;
    fail(file, `cannot export "${exported.local}", which is both imported and declared here: rename one of them`);
  }

  return module;
}
