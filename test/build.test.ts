import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { build } from "../src/build.ts";
import { readJson } from "../src/entries.ts";
import { relativePath } from "../src/flatten.ts";
import {
  assertCompiles,
  createLibrary,
  importOutput,
  leftovers,
  MINIMAL_FILES,
  readOutput,
  TYPESCRIPT,
  writeFiles,
} from "./utils.ts";

/** Compiler options that allow imports without extensions. */
const BUNDLER = { module: "ESNext", moduleResolution: "Bundler" };

/** Compiler options for libraries that use the types of Node, which are installed here and not in the library. */
const NODE_TYPES = { types: ["node"], typeRoots: [path.join(TYPESCRIPT, "../@types")] };

function listFiles(folder: string) {
  const files = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((file) => file.isFile());
  return files.map((file) => relativePath(folder, path.join(file.parentPath, file.name))).sort();
}

/** Compiles `user.ts` in the folder, which uses the library's output. */
function assertUserCompiles(folder: string) {
  assertCompiles(["--ignoreConfig", "--noEmit", "--strict", "--module", "NodeNext", path.join(folder, "user.ts")]);
}

test("emits JavaScript without comments and declarations with them", async () => {
  const { root, outDir } = createLibrary(
    {
      "src/index.ts": '/** Doc for a. */\nexport const a = 1; // note\nexport { b } from "./lib/b.js";',
      "src/other.ts": 'export { b } from "./lib/b.js";',
      "src/lib/b.ts":
        '"use client";\n/** Doc for b. */\nexport function b(): number { return 2; }\nexport const same = <T>(value: T) => value;',
      "dist/styles.css": "a {}",
    },
    // None of these may leak into the build.
    {
      declarationMap: true,
      declaration: true,
      sourceMap: true,
      sourceRoot: "/sources",
      mapRoot: "/maps",
      composite: true,
      outDir: "elsewhere",
    },
  );
  await build({ root, entries: { index: "src/index.ts", "nested/other": "src/other.ts" } });

  assert.deepEqual(listFiles(outDir), [
    "index.d.ts",
    "index.js",
    "lib.d.ts",
    "lib.js",
    "nested/other.d.ts",
    "nested/other.js",
    "styles.css",
  ]);
  assert.doesNotMatch(readOutput(outDir, "index.js") + readOutput(outDir, "lib.js"), /Doc|note|sourceMappingURL/);
  assert.match(readOutput(outDir, "lib.js"), /^"use client";/);
  assert.match(readOutput(outDir, "index.d.ts"), /\/\*\* Doc for a\. \*\//);
  assert.match(readOutput(outDir, "lib.d.ts"), /\/\*\* Doc for b\. \*\/\s*declare function b\(\): number;/);

  const { a, b } = await importOutput(outDir);
  assert.deepEqual([a, b()], [1, 2]);
  assert.deepEqual(leftovers(root), []);
});

test("types added by a plugin are visible to users of the package", async () => {
  const { root, outDir } = createLibrary({
    "src/index.ts": 'export * from "./types.js";',
    "src/types.ts": "export interface Props { name: string }\nexport interface Slide { src: string }",
    "src/plugin.ts": `import type { Ref } from "./types.js";
      declare module "./types.js" {
        interface Props { ref?: Ref; supports?: Slide[] }
        interface Ref { zoom: number }
      }
      export function createRef() { return { zoom: 1 } as Ref; }`,
  });
  await build({ root });
  assert.deepEqual(listFiles(outDir), ["index.d.ts", "index.js", "plugin.d.ts", "plugin.js", "types.d.ts", "types.js"]);

  const user = writeFiles({
    "package.json": '{ "type": "module" }',
    "tsconfig.json": JSON.stringify({
      // Errors in the declarations of the library count, too.
      compilerOptions: { strict: true, module: "NodeNext", types: [], noEmit: true, skipLibCheck: false },
    }),
    "index.ts": `import type { Props, Ref } from "library";
      import { createRef } from "library/plugin";
      const ref: Ref = createRef();
      export const props: Props = { name: "", ref, supports: [{ src: "" }] };
      // @ts-expect-error would pass if the type were lost
      ref.zoom = "";
      // @ts-expect-error would pass if the type were lost
      props.supports = [1];`,
  });
  fs.mkdirSync(path.join(user, "node_modules"));
  fs.symlinkSync(root, path.join(user, "node_modules/library"), "dir");
  assertCompiles(["-p", user]);
});

test("a type error fails the build and keeps the previous output", async () => {
  const { root, outDir } = createLibrary({
    "src/index.ts": 'export const a: number = "a";',
    "dist/index.js": "previous",
  });
  await assert.rejects(build({ root, entries: { index: "src/index.ts" } }), {
    message: /src\/index\.ts\(1,7\): error TS2322/,
  });
  assert.deepEqual(listFiles(outDir), ["index.js"]);
  assert.equal(readOutput(outDir, "index.js"), "previous");
  assert.deepEqual(leftovers(root), []);
});

test("errors in the code say that positions are not those in the source", async (t) => {
  const hint =
    /\n\nThe positions are in the flattened code, not in your files: see "Errors" in the README of steamroll\.$/;

  await t.test("after the error itself", async () => {
    const { root } = createLibrary({
      "src/index.ts": 'export { a } from "./lib/a.js";',
      "src/lib/a.ts": '\n\nexport const a: number = "a";',
    });
    await assert.rejects(build({ root }), ({ message }: Error) => {
      assert.match(message, /^src\/index\.ts\(1,7\): error TS2322/);
      assert.match(message, hint);
      return true;
    });
  });

  await t.test("but not errors in the options", async () => {
    const { root } = createLibrary(MINIMAL_FILES, { target: "nope" });
    await assert.rejects(build({ root }), ({ message }: Error) => {
      assert.match(message, /error TS6046/);
      assert.doesNotMatch(message, hint);
      return true;
    });
  });
});

test("annotations and licenses stay in JavaScript", async () => {
  const { root, outDir } = createLibrary({
    ...MINIMAL_FILES,
    "src/index.ts": `/*! license */
      const f = () => 1; // note
      /* plain */ export const a = /* @__PURE__ */ f();
      export function g() { return /* line
        break */ 1; }`,
  });
  await build({ root });
  const text = readOutput(outDir, "index.js");
  assert.match(text, /\/\*! license \*\//);
  assert.match(text, /const a = \/\* @__PURE__ \*\/ f\(\);/);
  assert.doesNotMatch(text, /note|plain|break/);
  assert.equal((await importOutput(outDir)).g(), undefined);
});

test("a plugin can extend an interface that the entry re-exports from another chunk", async () => {
  const { root, outDir } = createLibrary({
    "src/index.ts": 'export * from "./types.js";',
    "src/types.ts": "export interface Props { name: string }\nexport function view(props: Props) {}",
    "src/plugin.ts": `import { view } from "./types.js";
      declare module "./index.js" { interface Props { zoom?: number } }
      export const plugin = view;`,
  });
  await build({ root });
  assert.ok(fs.existsSync(path.join(outDir, "types.d.ts")));

  fs.writeFileSync(
    path.join(outDir, "user.ts"),
    `import "./plugin.js";
    import { view } from "./index.js";
    view({ name: "", zoom: 1 });
    // @ts-expect-error would pass if the type were lost
    view({ name: "", nope: 1 });`,
  );
  assertUserCompiles(outDir);
});

test("inferred types can come from another chunk", async () => {
  const { root, outDir } = createLibrary({
    "src/index.ts": 'import { make } from "./make.js"; export const x = make();',
    "src/plugin.ts": 'import { make } from "./make.js"; export const y = make();',
    "src/make.ts": "export interface Options { a: number } export function make(): Options { return { a: 1 }; }",
  });
  await build({ root });
  assert.match(readOutput(outDir, "index.d.ts"), /import\("\.\/make\.js"\)\.Options/);
});

test("inferred types from a chunk that is not imported have relative paths", async (t) => {
  for (const module of ["NodeNext", "ESNext"]) {
    await t.test(module, async () => {
      const { root, outDir } = createLibrary(
        {
          "src/index.ts": 'export { make } from "./models/make.js"; export type { Options } from "./models/types.js";',
          "src/plugin.ts": 'export type { Options } from "./models/types.js";',
          "src/hooks/deep/use.ts": 'import { make } from "../../models/make.js"; export const use = () => make();',
          "src/models/types.ts": "export interface Options { a: number }",
          "src/models/make.ts":
            'import type { Options } from "./types.js"; export function make(): Options { return { a: 1 }; }',
          "user.ts": `import { use } from "./dist/hooks/deep/use.js";
            export const a: number = use().a;
            // @ts-expect-error would pass if the type were lost
            export const b: string = use();`,
        },
        { module, moduleResolution: module === "ESNext" ? "Bundler" : module },
      );
      const entries = { index: "src/index.ts", plugin: "src/plugin.ts", "hooks/deep/use": "src/hooks/deep/use.ts" };
      await build({ root, entries });

      const text = readOutput(outDir, "hooks/deep/use.d.ts");
      assert.match(text, /import\("\.\.\/\.\.\/[\w/]+\.js"\)\.Options/);
      assert.doesNotMatch(text, /steamroll/);
      assertUserCompiles(root);
    });
  }
});

test("paths without extensions get them in the output", async (t) => {
  const make = "export interface Shape { a: number } export function make(): Shape { return { a: 1 }; }";

  await t.test("in imports and inferred types", async () => {
    const { root, outDir } = createLibrary(
      {
        "src/index.ts": 'import { make } from "./shapes"; export const one = make();',
        "src/plugin.ts": 'export { make } from "./shapes/make";',
        "src/shapes/index.ts": 'export { make } from "./make";',
        "src/shapes/make.ts": make,
        "user.ts": `import { one } from "./dist/index.js";
          import { make } from "./dist/plugin.js";
          export const a: number = one.a + make().a;
          // @ts-expect-error would pass if the type were lost
          export const b: string = one;`,
      },
      BUNDLER,
    );
    await build({ root });

    assert.match(readOutput(outDir, "index.d.ts"), /import\("\.\/shapes\/make\.js"\)\.Shape/);
    assert.match(readOutput(outDir, "plugin.js"), /from "\.\/shapes\/make\.js"/);
    assert.deepEqual((await importOutput(outDir)).one, { a: 1 });
    assertUserCompiles(root);
  });

  await t.test("in declare module", async () => {
    const { root, outDir } = createLibrary(
      {
        "src/index.ts": 'export { make } from "./shapes";',
        "src/plugin.ts": `import { make } from "./shapes";
          declare module "./shapes" { interface Shape { zoom?: number } }
          export const plugin = () => make().zoom;`,
        "src/shapes.ts": make,
        "user.ts": `import "./dist/plugin.js";
          import { make } from "./dist/index.js";
          export const zoom: number | undefined = make().zoom;
          // @ts-expect-error would pass if the type were lost
          export const nope = make().nope;`,
      },
      BUNDLER,
    );
    await build({ root });

    assert.match(readOutput(outDir, "plugin.d.ts"), /declare module "\.\/shapes\.js"/);
    assertUserCompiles(root);
  });
});

test("compiler options can come from another file", async () => {
  const { root, outDir } = createLibrary({
    "src/index.ts": "/** Doc for a. */\nexport const a = (b?: { c: number }) => b?.c;",
    // Such files often have the options that plain `tsc` needs to build. They must not get in the way.
    "config/tsconfig.build.json": JSON.stringify({
      extends: "../tsconfig.json",
      compilerOptions: {
        target: "ES2019",
        noEmit: false,
        rootDir: "../src",
        outDir: "../elsewhere",
        declaration: true,
        removeComments: true,
        rewriteRelativeImportExtensions: true,
      },
      include: ["../src"],
    }),
  });
  await build({ root });
  assert.match(readOutput(outDir, "index.js"), /b\?\.c/);
  await build({ root, project: "config/tsconfig.build.json" });
  assert.doesNotMatch(readOutput(outDir, "index.js"), /b\?\.c/);
  assert.match(readOutput(outDir, "index.d.ts"), /Doc for a/);
  assert.ok(!fs.existsSync(path.join(root, "elsewhere")));
});

test("compiler options of the library do not break the build", async () => {
  const { root, outDir } = createLibrary(
    {
      "src/index.ts": 'export { a } from "./utils.ts";',
      "src/utils.ts": "export const a = 1; export const testOnly = 2;",
    },
    { allowImportingTsExtensions: true, noUnusedLocals: true },
  );
  await build({ root });
  assert.deepEqual(listFiles(outDir), ["index.d.ts", "index.js", "plugin.d.ts", "plugin.js"]);
});

test("declarations written by hand", async (t) => {
  const types = `export interface T { a: 1 }
    declare const brand: unique symbol;
    export const tag: unique symbol;
    export type Id = string & { [brand]: true; [tag]: true };
    export default interface Options { b: T }`;
  const use =
    'import type { T } from "./types.js"; import type Options from "./types.js"; export type { Id } from "./types.js"; export const f = (t: T, o: Options) => t.a + o.b.a;';

  await t.test("in one chunk", async (t) => {
    for (const source of ["./types.js", "./types"]) {
      await t.test(source, async () => {
        const { root, outDir } = createLibrary(
          {
            "src/index.ts": use.replaceAll("./types.js", source),
            "src/types.d.ts": types,
          },
          source === "./types" ? BUNDLER : {},
        );
        await build({ root });
        assert.match(readOutput(outDir, "index.d.ts"), /interface T \{/);
        assert.equal((await importOutput(outDir)).f({ a: 1 }, { b: { a: 1 } }), 2);
      });
    }
  });

  await t.test("shared by two entries", async (t) => {
    for (const source of ["./types.js", "./types.d.ts"]) {
      await t.test(source, async () => {
        const files = {
          "src/index.ts": use.replaceAll("./types.js", source),
          "src/plugin.ts": `export type * from "${source}";`,
          "src/types.d.ts": types,
        };
        const { root, outDir } = createLibrary(
          {
            ...files,
            "user.ts":
              'import { f } from "./dist/index.js"; import type { T } from "./dist/plugin.js"; export const g = (t: T) => f(t, { b: t });',
          },
          { allowImportingTsExtensions: true },
        );
        await build({ root });
        assert.ok(fs.existsSync(path.join(outDir, "types.d.ts")));
        assert.doesNotMatch(readOutput(outDir, "index.js") + readOutput(outDir, "plugin.js"), /types/);
        assert.deepEqual(Object.keys(await importOutput(outDir, "types")), []);
        assertUserCompiles(root);
      });
    }
  });

  await t.test("whose imports load nothing", async () => {
    const { root, outDir } = createLibrary({
      "src/index.ts": 'import type { T } from "./types.js"; export const f = (t: T) => t.a;',
      "src/types.d.ts": 'import "pkg"; import { b } from "./plugin.js"; export interface T { a: 1; b?: typeof b }',
      "src/plugin.ts": 'export const b: number = JSON.parse("throws");',
      "node_modules/pkg/package.json": '{ "exports": { ".": { "types": "./index.d.ts" } } }',
      "node_modules/pkg/index.d.ts": "declare global { interface FromPackage { b: 1 } } export {};",
      "user.ts": 'import "./dist/index.js"; export const b = (value: FromPackage): 1 => value.b;',
    });
    await build({ root });
    assert.doesNotMatch(readOutput(outDir, "index.js"), /pkg|plugin/);
    assert.equal((await importOutput(outDir)).f({ a: 1 }), 1);
    // Users still get the types that the package adds.
    assertUserCompiles(root);
  });

  await t.test("with a default export that has no name", async (t) => {
    for (const [declaration, use] of [
      ["function (a: string): void;", 'f("a")'],
      ["function (a: string): void; export default function (a: number): void;", 'f("a"); f(1)'],
      ["class { a: string; m(): void }", "new f().m()"],
      ["abstract class { a: string; m(): void }", "f.prototype.m()"],
    ]) {
      await t.test(declaration, async () => {
        const { root } = createLibrary({
          "src/index.ts": 'import type F from "./types.js"; export type G = typeof F;',
          "src/types.d.ts": `export default ${declaration}`,
          "user.ts": `import type { G } from "./dist/index.js"; export const g = (f: G) => { ${use}; };`,
        });
        await build({ root });
        assertUserCompiles(root);
      });
    }
  });

  await t.test("but not for JavaScript", async () => {
    const files = {
      "src/v.js": "export const v = 1;",
      "src/v.d.ts": "export declare const v: number;",
    };
    for (const index of [
      'import { v } from "./v.js"; export const a = v;',
      'export { v } from "./v.js";',
      'export * from "./v.js";',
      'import { v } from "./v.js"; export { v };',
    ]) {
      const { root } = createLibrary({ ...files, "src/index.ts": index });
      await assert.rejects(build({ root }), /src[\\/]index\.ts: "\.?\/?v(\.js)?" .*v\.d\.ts/, index);
    }
  });
});

test("augmentations loaded only for types reach the declarations, but not JavaScript", async (t) => {
  for (const keyword of ["import", "export"]) {
    await t.test(`${keyword} type {}`, async () => {
      const { root, outDir } = createLibrary({
        "src/index.ts": `${keyword} type {} from "pkg/augment"; export const a = (s: Shared) => s.pkg;`,
        "node_modules/pkg/package.json": '{ "exports": { "./augment": { "types": "./augment.d.ts" } } }',
        "node_modules/pkg/augment.d.ts": "declare global { interface Shared { pkg: 1 } } export {};",
      });
      await build({ root });

      assert.match(readOutput(outDir, "index.d.ts"), /from "pkg\/augment";/);
      assert.doesNotMatch(readOutput(outDir, "index.js"), /augment/);
    });
  }
});

test("output that is not JavaScript modules is rejected", async (t) => {
  await t.test("CommonJS", async () => {
    const manifest = JSON.stringify({ exports: "./dist/index.js" });
    const { root } = createLibrary({ ...MINIMAL_FILES, "package.json": manifest });
    await assert.rejects(build({ root }), /package\.json: "type" must be "module"/);
  });

  await t.test("preserved JSX", async (t) => {
    const files = {
      "src/index.tsx":
        "declare global { namespace JSX { interface IntrinsicElements { i: object } } } export const a = () => <i />;",
    };
    for (const jsx of ["preserve", "react-native"]) {
      await t.test(jsx, async () => {
        const { root, outDir } = createLibrary(files, { jsx });
        await assert.rejects(
          build({ root }),
          /"index\.js" (was not written|still has JSX): "jsx": "preserve" and "react-native" are not supported/,
        );
        assert.ok(!fs.existsSync(outDir));
      });
    }
  });
});

test("path aliases are rejected", async (t) => {
  const options = { paths: { "@/*": ["./src/*"], untyped: ["./types/untyped.d.ts"] } };
  const types = { "src/x.d.ts": "export type X = 1;" };
  const rejected = {
    "for types": { ...types, "src/index.ts": 'import type { X } from "@/x.js"; export const y: X = 1;' },
    "for code": { "src/x.ts": "export const x = 1;", "src/index.ts": 'export { x } from "@/x.js";' },
    "in import types": { ...types, "src/index.ts": 'export const y: import("@/x.js").X = 1;' },
  };
  for (const [name, files] of Object.entries(rejected)) {
    await t.test(name, async () => {
      const { root, outDir } = createLibrary(files, options);
      await assert.rejects(
        build({ root }),
        /index\.ts: "@\/x\.js" is not in package\.json and not installed: path aliases/,
      );
      assert.equal(fs.existsSync(outDir), false);
    });
  }

  await t.test("but not types for a package that has none", async () => {
    const { root, outDir } = createLibrary(
      {
        "src/index.ts": 'import type { X } from "untyped"; export const y: X = 1;',
        "types/untyped.d.ts": "export type X = 1;",
        "node_modules/untyped/package.json": '{ "name": "untyped" }',
      },
      options,
    );
    await build({ root });
    assert.match(readOutput(outDir, "index.d.ts"), /from "untyped"/);
  });

  await t.test("but not packages that are built into Node, or only have types", async () => {
    const { root } = createLibrary(
      {
        "src/index.ts":
          'import { sep } from "path"; import type { V } from "typed"; export const y = (v: V) => [v, sep];',
        "node_modules/@types/typed/index.d.ts": "export type V = 1;",
        "node_modules/@types/typed/package.json": '{ "name": "@types/typed", "types": "index.d.ts" }',
      },
      NODE_TYPES,
    );
    await build({ root });
  });
});

test("inferred types that a package does not export are rejected", async (t) => {
  const files = {
    "node_modules/pkg/package.json": '{ "exports": { ".": { "types": "./index.d.ts" } } }',
    "node_modules/pkg/index.d.ts":
      'import type { Secret } from "./internal.js"; export interface Open { b: 1 } export function make(): Secret; export function open(): Open;',
    "node_modules/pkg/internal.d.ts": "export interface Secret { a: 1 }",
  };
  for (const name of ["index", "hooks/deep/use"]) {
    await t.test(name, async () => {
      const source = `src/${name}.ts`;
      const { root, outDir } = createLibrary({
        ...files,
        [source]: 'import { make } from "pkg"; export const x = make();',
      });
      await assert.rejects(build({ root, entries: { [name]: source } }), {
        message: `${name}.d.ts: an inferred type comes from "pkg/internal.js", which its package does not export: add a type annotation`,
      });
      assert.ok(!fs.existsSync(outDir));
    });
  }

  await t.test("but not those that it exports", async () => {
    const { root, outDir } = createLibrary({
      ...files,
      "src/index.ts": 'import { open } from "pkg"; export const x = open();',
    });
    await build({ root });
    assert.match(readOutput(outDir, "index.d.ts"), /import\("pkg"\)\.Open/);
  });
});

test("a library without TypeScript is rejected", async () => {
  const { root } = createLibrary({ "src/index.ts": "export {};" });
  fs.rmSync(path.join(root, "node_modules/typescript"));
  await assert.rejects(build({ root, entries: { index: "src/index.ts" } }), /TypeScript is not installed/);
});

test("a solution-style file is rejected", async (t) => {
  await t.test("tsconfig.json", async () => {
    const { root } = createLibrary({
      ...MINIMAL_FILES,
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./tsconfig.app.json" }] }),
    });
    await assert.rejects(build({ root }), /tsconfig\.json: has "references" but no files of its own/);
  });

  await t.test("another file", async () => {
    const { root } = createLibrary({
      ...MINIMAL_FILES,
      "solution.json": '{ "files": [], "references": [{ "path": "." }] }',
    });
    await assert.rejects(
      build({ root, project: "solution.json" }),
      /solution\.json: has "references" but no files of its own/,
    );
  });

  await t.test("with comments and trailing commas", async () => {
    const { root } = createLibrary({
      ...MINIMAL_FILES,
      "tsconfig.json": `// Solution
      {
        "$schema": "https://json.schemastore.org/tsconfig", /* "include": ["src"], */
        "files": [],
        "references": [{ "path": "./tsconfig.app.json", }, ], // app
      }`,
    });
    await assert.rejects(build({ root }), /tsconfig\.json: has "references" but no files of its own/);
  });

  await t.test("with its own options, but not the file that it references", async () => {
    const { root, outDir } = createLibrary(MINIMAL_FILES);
    const file = path.join(root, "tsconfig.json");
    fs.copyFileSync(file, path.join(root, "tsconfig.app.json"));
    const { compilerOptions } = readJson(file);
    const config = { compilerOptions, files: [], references: [{ path: "./tsconfig.app.json" }] };
    fs.writeFileSync(file, JSON.stringify(config));
    await assert.rejects(build({ root }), /use -p with the file that has the compiler options for the library$/);
    await build({ root, project: "tsconfig.app.json" });
    assert.equal((await importOutput(outDir)).a, 1);
  });

  await t.test("but not one that compiles files itself", async () => {
    const { root, outDir } = createLibrary(MINIMAL_FILES);
    const file = path.join(root, "tsconfig.json");
    const config = readJson(file);
    // The build replaces `references`, so the referenced file does not need to exist.
    fs.writeFileSync(file, JSON.stringify({ ...config, references: [{ path: "./tsconfig.node.json" }] }));
    await build({ root });
    assert.equal((await importOutput(outDir)).a, 1);
  });
});

test("compiler options must come from a file that exists", async () => {
  const { root } = createLibrary({ ...MINIMAL_FILES, "config/tsconfig.json": "{}" });
  // `tsc` would accept the last one, but it would not be checked for `references`.
  for (const project of ["nope.json", "config", "", "config/tsconfig"]) {
    await assert.rejects(build({ root, project }), {
      message: `${path.resolve(root, project)}: not a file, but compiler options come from it`,
    });
  }
});

test("a plugin imports the types that it uses, even if another plugin extends them", async () => {
  const { root, outDir } = createLibrary({
    "src/index.ts": "export interface Props { name: string }\nexport interface Slide { src: string }",
    "src/plugin.ts": `declare module "./index.js" {
        interface Props { video?: Video }
        interface Video extends Slide { poster: string }
      }
      export const plugin = 1;`,
    "src/other.ts": 'declare module "./index.js" { interface Slide { title?: string } }\nexport const other = 1;',
  });
  await build({ root, entries: { index: "src/index.ts", plugin: "src/plugin.ts", other: "src/other.ts" } });

  // Does not load the other plugin, which would hide a missing import.
  fs.writeFileSync(
    path.join(outDir, "user.ts"),
    `import "./plugin.js";
    import type { Props } from "./index.js";
    export const props: Props = { name: "", video: { src: "", poster: "" } };
    // @ts-expect-error would pass if the type were lost
    props.video = { src: 1, poster: "" };`,
  );
  assertUserCompiles(outDir);
});

test("an extended package does not replace types of the library that have the same names", async () => {
  const { root } = createLibrary({
    "src/index.ts": `import type {} from "pkg"; import type { Theme as MyTheme } from "./theme.js";
      declare module "pkg" { interface Config { t: MyTheme } } export type T = MyTheme;`,
    "src/theme.ts": "export interface Theme { mine: 1 }",
    "node_modules/pkg/package.json": '{ "exports": { ".": { "types": "./index.d.ts" } } }',
    "node_modules/pkg/index.d.ts": "export interface Theme { p: 1 } export interface Config { theme: Theme }",
    "user.ts":
      'import type { Config } from "pkg"; import type {} from "./dist/index.js"; export const f = (c: Config) => [c.t.mine, c.theme.p];',
  });
  await build({ root });
  assertUserCompiles(root);
});

test("a declared value that is exported does not reach JavaScript", async () => {
  const { root, outDir } = createLibrary({
    "src/index.ts": 'export * from "./shared.js"; export const x = 1;',
    "src/plugin.ts": 'import { brand } from "./shared.js"; export type B = { [brand]: 1 }; export const y = 1;',
    "src/shared.ts": "export declare const brand: unique symbol; export type A = { [brand]: 1 };",
  });
  await build({ root });
  assert.deepEqual(Object.keys(await importOutput(outDir)), ["x"]);
  assert.deepEqual(Object.keys(await importOutput(outDir, "plugin")), ["y"]);
  assert.match(readOutput(outDir, "index.d.ts"), /brand/);
});

test("/// <reference> loads types, and stays in declarations only with preserve", async (t) => {
  for (const [name, preserve] of Object.entries({ without: "", with: ' preserve="true"' })) {
    await t.test(`${name} it`, async () => {
      const comment = `/// <reference types="globals"${preserve} />`;
      const { root, outDir } = createLibrary(
        {
          "node_modules/globals/package.json": '{ "name": "globals", "types": "index.d.ts" }',
          "node_modules/globals/index.d.ts": "interface FromGlobals { a: number }",
          "src/index.ts": 'export { b } from "./b.js";',
          "src/b.ts": `${comment}\nimport { sep } from "node:path";\nexport const b = (x: FromGlobals) => x.a + sep;`,
          "node_modules/@types/node/index.d.ts": 'declare module "node:path" { export const sep: string; }',
          "node_modules/@types/node/package.json": '{ "name": "@types/node", "types": "index.d.ts" }',
        },
        { types: ["node"] },
      );
      await build({ root });
      assert.equal(readOutput(outDir, "index.d.ts").startsWith(comment), preserve !== "");
      assert.doesNotMatch(readOutput(outDir, "index.js"), /<reference/);
    });
  }
});

test("a license above an import stays, once", async () => {
  const { root, outDir } = createLibrary(
    {
      ...MINIMAL_FILES,
      "src/index.ts": '/*! license */\n// note\nimport { b } from "./b.js";\nexport const a = b;',
      "src/b.ts": '/*! license */\nimport { sep } from "node:path";\nexport const b = sep;',
    },
    NODE_TYPES,
  );
  await build({ root });
  for (const file of ["index.js", "index.d.ts"]) {
    const text = readOutput(outDir, file);
    assert.equal(text.match(/\/\*! license \*\//g)?.length, 1);
    assert.doesNotMatch(text, /note/);
  }
});

test("stripInternal does not break the declarations", async () => {
  const { root } = createLibrary(
    {
      "src/index.ts": "/** @internal */\nexport const hidden = 1;\nexport const shown = 2;",
      "user.ts": 'import { hidden, shown } from "./dist/index.js"; export const sum: number = hidden + shown;',
    },
    { stripInternal: true },
  );
  await build({ root });
  assertUserCompiles(root);
});

test("entries must match the case of their files", async () => {
  const { root } = createLibrary({
    ...MINIMAL_FILES,
    "package.json": JSON.stringify({
      type: "module",
      exports: { ".": "./dist/index.js", "./plugin": "./dist/Plugin.js" },
    }),
  });
  await assert.rejects(build({ root }), /src\/Plugin\.ts/);
});

test("a library can have the compatibility package of TypeScript 6, which only has tsc6", async () => {
  const { root, outDir } = createLibrary(MINIMAL_FILES);
  const typescript = path.join(root, "node_modules/typescript");
  fs.rmSync(typescript);
  fs.mkdirSync(typescript);
  fs.writeFileSync(path.join(typescript, "package.json"), '{ "bin": { "tsc6": "./tsc6.cjs" } }');
  fs.writeFileSync(path.join(typescript, "tsc6.cjs"), `require(${JSON.stringify(path.join(TYPESCRIPT, "bin/tsc"))});`);
  await build({ root });
  assert.equal((await importOutput(outDir)).a, 1);
});
