import assert from "node:assert/strict";
import { test } from "node:test";

import { build, compile, run } from "./utils.ts";

test("colliding names are renamed everywhere they are used", async () => {
  const result = await run({
    "index.ts": 'import { get as a } from "./a.js"; import { get as b } from "./b.js"; export const all = [a(), b()];',
    "a.ts": "const value = 1; export function get() { return { value }; }",
    "b.ts": "const value = 2; export function get() { return { value, own: ((value: number) => value)(3) }; }",
  });
  assert.deepEqual(result.all, [{ value: 1 }, { value: 2, own: 3 }]);
});

test("exports", async (t) => {
  await t.test("types are marked as types", () => {
    const { index } = build({
      "index.ts": 'export * from "./a.js"; export type { C } from "./a.js";',
      "a.ts": "export type T = 1; export interface I {} export class C {} export enum E { A }",
    });
    assert.match(index, /export \{ type C, type T, type I, E \};/);
  });

  await t.test("export * skips the default export", async () => {
    const result = await run({
      "index.ts": 'export * from "./a.js";',
      "a.ts": "export default 1; export const a = 1;",
    });
    assert.deepEqual(Object.keys(result), ["a"]);
  });

  await t.test("export * exports values that export type * has, too", async (t) => {
    const stars = ['export type * from "./a.js";', 'export * from "./a.js";'];
    for (const index of [stars.join("\n"), stars.toReversed().join("\n")]) {
      await t.test(index.split("\n")[0], async () => {
        const { x } = await run({ "index.ts": index, "a.ts": "export const x = 1;" });
        assert.equal(x, 1);
      });
    }
  });

  await t.test("circular export * resolves", async () => {
    const result = await run({
      "index.ts": 'export * from "./a.js";',
      "a.ts": 'export * from "./b.js"; export const a = 1;',
      "b.ts": 'export * from "./a.js"; export const b = 2;',
    });
    assert.deepEqual({ ...result }, { a: 1, b: 2 });
  });
});

test("default exports", async (t) => {
  const cases: Record<string, [source: string, expected: unknown]> = {
    "named function": ["export default function f() { return 1; }", 1],
    "anonymous function": ["export default function () { return 1; }", 1],
    "anonymous async generator": ["export default async function* () { yield 1; }", "[object AsyncGenerator]"],
    "anonymous class": ["export default class { static v = 1; }", 1],
    "arrow function": ["export default () => 1;", 1],
    "expression wrapping a same-named local": ["function make() { return 1; } export default (() => make) ();", 1],
    identifier: ["const f = () => 1; export default f;", 1],
  };
  for (const [name, [source, expected]] of Object.entries(cases)) {
    await t.test(name, async () => {
      const files = { "index.ts": 'export { default } from "./make.js"; export const make = 0;', "make.ts": source };
      const { default: value, make } = await run(files);
      const result = "v" in value ? value.v : value();
      assert.equal(typeof result === "object" ? String(result) : result, expected);
      assert.equal(make, 0);
    });
  }
});

test("external imports", async (t) => {
  await t.test("are merged across modules", () => {
    const { index } = build({
      "index.ts": 'import { join } from "node:path"; export { a } from "./a.js"; export const b = join("b");',
      "a.ts": 'import { join as j } from "node:path"; import * as path from "node:path"; export const a = j(path.sep);',
    });
    assert.equal(index.match(/\bjoin\b[^;]*from "node:path"/g)?.length, 1);
    assert.match(index, /import \* as path from "node:path";/);
  });

  await t.test("keep the order of the source", () => {
    const sources = (text: string) => [...text.matchAll(/^import .*?"([^"]+)";$/gm)].map(([, source]) => source);
    const { index } = build({
      "index.ts": `import { Slider } from "slider"; import { b } from "./b.js";
        import * as last from "last"; export const a = [Slider, b, last];`,
      "b.ts":
        'import base, { extra } from "base"; import { theme } from "theme"; export const b = [base, extra, theme];',
    });
    assert.deepEqual([...new Set(sources(index))], ["slider", "base", "theme", "last"]);
  });

  await t.test("can be re-exported", async () => {
    const result = await run({ "index.ts": 'export { join as j } from "node:path"; export { sep } from "node:path";' });
    assert.deepEqual(Object.keys(result), ["j", "sep"]);
  });

  await t.test("can be re-exported as default", async () => {
    const files = { "index.ts": 'export { default } from "node:path";' };
    assert.match(build(files).index, /import node_path from "node:path";/);
    assert.equal(typeof (await run(files)).default.join, "function");
    assert.equal(
      typeof (await run({ "index.ts": 'export { join as default } from "node:path";' })).default,
      "function",
    );
    assert.equal(
      typeof (await run({ "index.ts": 'import * as p from "node:path"; export default p;' })).default.join,
      "function",
    );
  });

  await t.test("that load only types stay type-only", () => {
    const { index } = build({ "index.ts": 'import type {} from "pkg/augmentation"; export const a = 1;' });
    assert.match(index, /^export type \{\} from "pkg\/augmentation";/);
  });

  await t.test("stay type-only when every use is", () => {
    const { index } = build({
      "index.ts": 'import type { A } from "pkg"; import { B } from "pkg"; export const x = (a: A, b: B) => 1;',
    });
    assert.match(index, /import type \{ A, B \} from "pkg";/);
  });
});

test("declare module", async (t) => {
  const types = "export interface Props { a: Slide } export interface Slide { s: 1 }";
  const entries = { types: "types.ts", "plugins/zoom/index": "plugins/zoom/index.ts" };

  await t.test("points to the chunk and imports the target's names", () => {
    const output = build(
      {
        "types.ts": types,
        "plugins/zoom/index.ts": `import type { ZoomRef } from "../../types.js";
          declare module "../../types.js" { interface Props { zoom: ZoomRef; slide: Slide } interface ZoomRef { z: 1 } }
          export const ref: ZoomRef = { z: 1 };`,
      },
      entries,
    );
    const zoom = output["plugins/zoom/index"];
    assert.match(zoom, /declare module "\.\.\/\.\.\/types\.js"/);
    assert.match(zoom, /import type \{ Slide, ZoomRef \} from "\.\.\/\.\.\/types\.js";/);
    assert.doesNotMatch(output.types, /ZoomRef/);
  });

  await t.test("export * keeps passing on types that are added later", () => {
    const files = {
      "index.ts": 'export * from "./all.js"; export * from "./plain.js";',
      "listed.ts": 'export type { Props } from "./types.js";',
      "all.ts": 'export * from "./types.js";',
      "plain.ts": "export const plain = 1;",
      "types.ts": types,
      "plugin.ts": `import type { Ref } from "./types.js";
        declare module "./types.js" { interface Ref { z: 1 } }
        export type { Ref };`,
    };
    const output = build(files, { index: "index.ts", core: "index.ts", listed: "listed.ts", plugin: "plugin.ts" });
    assert.equal(output.index.match(/export type \*.*/g)?.join(), 'export type * from "./types.js";');
    assert.match(output.core, /export type \* from "\.\/types\.js";/);
    assert.doesNotMatch(output.listed, /\*/);
    assert.match(output.plugin, /export type \{ Ref \} from "\.\/types\.js";/);
  });

  await t.test("exports the interface it extends", () => {
    const files = {
      "index.ts": 'export { view } from "./types.js"; export { button } from "./button.js";',
      "types.ts": "export interface Props { a: 1 } export function view(props: Props) {}",
      "button.ts": "interface Props { b: 1 } export const button = (props: Props) => 1;",
      "plugin.ts": 'declare module "./types.js" { interface Props { zoom?: 1 } } export {};',
    };
    const entries = { index: "index.ts", plugin: "plugin.ts" };
    assert.match(build(files, entries).index, /export \{ view, button, type Props \};/);
    const clash = { ...files, "index.ts": `${files["index.ts"]} export interface Props { c: 1 }` };
    assert.throws(() => build(clash, entries), /plugin\.ts: cannot extend "Props": "index\.js" exports something else/);
  });

  await t.test("can name a file that passes on the interface with export *", () => {
    const files = {
      "index.ts": 'export * from "./types.js";',
      "types.ts": "export interface Props { a: 1 }",
      "plugin.ts": 'declare module "./index.js" { interface Props { zoom?: 1 } } export {};',
      "other.ts": 'export type { Props } from "./types.js";',
      "barrel.ts": 'export * from "./types.js";',
    };
    const entries = { index: "index.ts", plugin: "plugin.ts" };
    assert.match(build(files, entries).index, /export \{ type Props \};/);
    const { index } = build(files, { ...entries, other: "other.ts" });
    assert.match(index, /export type \{ Props \} from "\.\/types\.js";/);

    // The barrel is shared by two entries, and leaves no output of its own.
    const shared = {
      ...files,
      "index.ts": 'export * from "./barrel.js";',
      "other.ts": 'export * from "./barrel.js";',
      "third.ts": 'export type { Props } from "./types.js";',
      "plugin.ts": files["plugin.ts"].replace("index", "barrel"),
    };
    assert.throws(
      () => build(shared, { ...entries, other: "other.ts", third: "third.ts" }),
      /plugin\.ts: declare module must name the file that declares "Props": types\.ts/,
    );
  });

  await t.test("cannot add a type to a shared file that only re-exports", () => {
    const files = {
      "index.ts": 'export * from "./barrel.js"; export const index = 1;',
      "other.ts": 'export * from "./barrel.js"; export const other = 1;',
      "barrel.ts": 'export * from "./types.js";',
      "types.ts": "export interface Props { a: 1 }",
      "plugin.ts": 'declare module "./barrel.js" { interface Added { z: 1 } } export {};',
    };
    const entries = { index: "index.ts", other: "other.ts", plugin: "plugin.ts" };
    assert.throws(() => build(files, entries), {
      message:
        /plugin\.ts: declare module "\.\/barrel\.js": barrel\.ts declares nothing itself, name a file that does$/,
    });

    const plugin = files["plugin.ts"].replace("barrel", "types");
    assert.match(build({ ...files, "plugin.ts": plugin }, entries).index, /export type \* from "\.\/types\.js";/);
    const barrel = `${files["barrel.ts"]} export interface Own { b: 1 }`;
    assert.match(build({ ...files, "barrel.ts": barrel }, entries).index, /export type \* from "\.\/barrel\.js";/);
  });

  await t.test("must target a module of the library", () => {
    const files = { "index.ts": 'declare module "./a.js" { interface A {} } export {};', "a.ts": "export {};" };
    assert.throws(() => build(files), /not part of the library/);
  });

  await t.test("of a package keeps the names that it uses, as the package may export others", async (t) => {
    const theme = "export interface Theme { mine: 1 }";
    const block = (type: string, name = "pkg") => `declare module "${name}" { interface Config { t: ${type} } }`;

    await t.test("for a type of the library", () => {
      const index = `import type { Theme as MyTheme } from "./theme.js"; ${block("MyTheme")} export type { MyTheme as Theme };`;
      const output = build({ "index.ts": index, "theme.ts": theme });
      assert.match(output.index, /\{ t: MyTheme \}/);
      assert.match(output.index, /interface MyTheme \{ mine: 1 \}/);
      assert.match(output.index, /export \{ type MyTheme as Theme \};/);
    });

    await t.test("for a type from another chunk", () => {
      const index = `import type { Theme as MyTheme } from "./theme.js"; ${block("MyTheme")} export type A = MyTheme;`;
      const files = { "index.ts": index, "other.ts": 'export type { Theme } from "./theme.js";', "theme.ts": theme };
      const output = build(files, { index: "index.ts", other: "other.ts" });
      assert.match(output.index, /import type \{ Theme as MyTheme \} from/);
      assert.match(output.index, /\{ t: MyTheme \}/);
      assert.match(output.theme ?? output.other, /interface Theme \{ mine: 1 \}/);
    });

    await t.test("for a type of another package", () => {
      const output = build({
        "a.ts": 'import type { Theme } from "other"; export const a: Theme = 1;',
        "index.ts": `export { a } from "./a.js"; import type { Theme as OtherTheme } from "other"; ${block("OtherTheme")}`,
      });
      assert.match(output.index, /import type \{ Theme as OtherTheme \} from "other";/);
      assert.match(output.index, /const a: OtherTheme = 1;/);
      assert.match(output.index, /\{ t: OtherTheme \}/);
    });

    await t.test("with a suffix if the name is taken", () => {
      const output = build({
        "index.ts": `import type { Theme as MyTheme } from "./theme.js"; import { b } from "./b.js"; ${block("MyTheme")} export const a = b;`,
        "b.ts": "interface MyTheme { b: 1 } export const b = {} as MyTheme;",
        "theme.ts": theme,
      });
      assert.match(output.index, /interface MyTheme \{ b: 1 \}/);
      assert.match(output.index, /\{ t: MyTheme\$1 \}/);
      assert.match(output.index, /interface MyTheme\$1 \{ mine: 1 \}/);
    });

    await t.test("with a suffix if blocks use different names", () => {
      const output = build({
        "index.ts": `export * from "./b.js"; import type { Theme as One } from "./theme.js"; ${block("One")}`,
        "b.ts": `import type { Theme as Two } from "./theme.js"; ${block("Two", "pkg-two")} export const b = 1;`,
        "theme.ts": theme,
      });
      const [, name] = output.index.match(/interface (\S+) \{ mine: 1 \}/)!;
      assert.match(name, /\$1$/);
      assert.equal(output.index.split(`{ t: ${name} }`).length, 3);
    });
  });

  await t.test("declare global is left alone", () => {
    const block = "declare global { interface Window { own: 1 } }";
    assert.ok(build({ "index.ts": `${block} export {};` }).index.includes(block));
  });
});

test("an import that is only exported again still runs in its place", async () => {
  const result = await run({
    "index.ts":
      'import { b } from "./b.js"; import { a } from "./a.js"; import { log } from "./log.js"; export { b, a, log };',
    "a.ts": 'import { log } from "./log.js"; export const a = log.push("a");',
    "b.ts": 'import { log } from "./log.js"; export const b = log.push("b");',
    "log.ts": "export const log: string[] = [];",
  });
  assert.deepEqual(result.log, ["b", "a"]);
});

test("unsupported syntax is rejected", async (t) => {
  const cases: Record<string, [source: string, message: RegExp]> = {
    "external export *": ['export * from "pkg";', /export \* from "pkg" is not supported/],
    "deferred import": [
      'import defer * as pkg from "pkg"; export const z = () => pkg.run();',
      /index\.ts: import defer from "pkg" is not supported/,
    ],
    "dynamic import": ['export const z = () => import("./a.js");', /dynamic import\(\) is not supported/],
    "import type": ['export type Z = import("./a.js").T;', /types are not supported/],
    "import attributes": [
      'import data from "pkg/data.json" with { type: "json" }; export const z = data;',
      /index\.ts: import attributes are not supported: "pkg\/data\.json"/,
    ],
    "import attributes on a file of the library": [
      'import data from "./data.json" with { type: "json" }; export const z = data;',
      /import attributes are not supported: "\.\/data\.json"/,
    ],
    "import attributes without names": [
      'import "pkg/style.css" with { type: "css" };',
      /import attributes are not supported: "pkg\/style\.css"/,
    ],
    "attributes on a re-export": [
      'export { default as data } from "pkg/data.json" with { type: "json" };',
      /import attributes are not supported: "pkg\/data\.json"/,
    ],
    "command-line script": [
      '#!/usr/bin/env node\nimport "pkg"; export const z = 1;',
      /index\.ts: command-line scripts \("#!"\) are not supported/,
    ],
    "import * from a file of the library": [
      'import * as ns from "./a.js"; export const z = ns.a;',
      /index\.ts: import \* as ns from "\.\/a\.js" is only supported for packages/,
    ],
    "import type * from a file of the library": [
      'import type * as ns from "./a.js"; export type Z = ns.T;',
      /index\.ts: import \* as ns from "\.\/a\.js" is only supported for packages/,
    ],
    "export * as from a file of the library": [
      'export * as ns from "./a.js";',
      /index\.ts: export \* as ns from "\.\/a\.js" is only supported for packages/,
    ],
    namespace: ["export namespace N { export const a = 1; }", /namespaces are not supported/],
    "export assignment": ["const a = 1; export = a;", /index\.ts: unsupported top-level code on line 1/],
    "a call at the top level": [
      "export const z = 1;\nconsole.log(z);",
      /index\.ts: unsupported top-level code on line 2/,
    ],
    "control flow at the top level": ["export let z = 1;\n\nif (z) z = 2;", /unsupported top-level code on line 3/],
    "import of a file for side effects": ['import "./a.js";', /index\.ts: imports without names .*: "\.\/a\.js"/],
    "import of a stylesheet": ['import "./style.css";', /index\.ts: imports without names .*: "\.\/style\.css"/],
    "import of a package for side effects": ['import "pkg/setup";', /imports without names .*: "pkg\/setup"/],
    "import with empty braces": ['import {} from "pkg";', /imports without names .*: "pkg"/],
    "export with empty braces": ['export {} from "./a.js";', /imports without names .*: "\.\/a\.js"/],
    "import type with empty braces from the library": [
      'import type {} from "./a.js";',
      /imports without names .*: "\.\/a\.js"/,
    ],
    "JSX comment": [
      "/** @jsxImportSource @emotion/react */ export {};",
      /"@jsxImportSource" comments are not supported/,
    ],
    "missing export": ['export { nope } from "./a.js";', /has no export named "nope"/],
    "missing file": ['export { a } from "./nope.js";', /cannot resolve "\.\/nope\.js"/],
    "syntax error": ["export const = 1;", /index\.ts: /],
  };
  for (const [name, [source, message]] of Object.entries(cases)) {
    await t.test(name, () => {
      assert.throws(() => build({ "index.ts": source, "a.ts": "export const a = 1; export type T = 1;" }), message);
    });
  }

  await t.test("exports of a name that is both imported and declared", () => {
    const type = 'import type { T } from "./a.js"; const T = 1;';
    const value = 'import { a } from "./a.js";';
    const files = { "a.ts": "export const a = 1; export type T = 1;" };
    for (const source of [`${type} export { T };`, `${type} export default T;`, `${value} export type a = typeof a;`]) {
      const message = /index\.ts: cannot export "\w", which is both imported and declared here/;
      assert.throws(() => build({ ...files, "index.ts": source }), message, source);
    }
    assert.doesNotThrow(() => build({ ...files, "index.ts": `${type} export const b: T = T;` }));
  });

  await t.test("ambiguous export *", () => {
    const files = {
      "index.ts": 'export * from "./a.js"; export * from "./b.js";',
      "a.ts": "export const x = 1;",
      "b.ts": "export const x = 2;",
    };
    assert.throws(() => build(files), /"x" is exported twice/);
  });
});

test("exported declarations keep their names when they collide with internal ones", async (t) => {
  const files = {
    "a.ts":
      "class NotFoundError extends Error {} export function isMissing(e: unknown) { return e instanceof NotFoundError; }",
    "b.ts": "export class NotFoundError extends Error {}",
  };
  for (const index of [
    'export { isMissing } from "./a.js"; export { NotFoundError } from "./b.js";',
    'export { NotFoundError } from "./b.js"; export { isMissing } from "./a.js";',
  ]) {
    await t.test(index, () => {
      const output = build({ ...files, "index.ts": index }).index;
      assert.match(output, /class NotFoundError\$1 extends Error \{\}/);
      assert.match(output, /instanceof NotFoundError\$1;/);
    });
  }
});

test("components keep a capitalized name", async (t) => {
  const entries = { index: "index.tsx" };

  await t.test("when the default export has no name", () => {
    const { index } = build(
      {
        "index.tsx": 'import Button from "./button.js"; export const app = <Button>1</Button>;',
        "button.tsx": "export default (props: object) => <span />;",
      },
      entries,
    );
    assert.match(index, /const Button = \(props/);
    assert.match(index, /<Button>1<\/Button>/);
  });

  await t.test("when imported under another name", () => {
    const { index } = build(
      {
        "index.tsx":
          'import { button as Button } from "./button.js"; export { button } from "./button.js"; export const app = <Button />;',
        "button.tsx": "export function button() { return null; }",
      },
      entries,
    );
    assert.match(index, /function Button\(\)/);
    assert.match(index, /<Button \/>/);
    assert.match(index, /export \{ Button as button, app \};/);
  });
});

test("a declaration does not shadow a global used elsewhere in the chunk", async () => {
  const result = await run({
    "index.ts": 'import { parseInt as own } from "./a.js"; export const all = [parseInt("7px"), own()];',
    "a.ts": 'export function parseInt() { return "own"; }',
  });
  assert.deepEqual(result.all, [7, "own"]);
});

test("globals declared by modules keep their names", async (t) => {
  const own = "const DEV = 5; export const b = DEV;";
  const cases: Record<string, [string, unknown]> = {
    "also used without a declaration": ["export const b = DEV;", 7],
    "next to a variable with the same name": [own, 5],
    "guarded by typeof": ['export const b = typeof DEV !== "undefined" && DEV;', 7],
  };
  (globalThis as { DEV?: number }).DEV = 7;
  t.after(() => delete (globalThis as { DEV?: number }).DEV);

  for (const [name, [b, expected]] of Object.entries(cases)) {
    await t.test(name, async () => {
      const index = 'declare const DEV: number; import { b } from "./b.js"; export const all = [DEV, b];';
      assert.deepEqual((await run({ "index.ts": index, "b.ts": b })).all, [7, expected]);
      // The declaration can also come first.
      const reversed = `import { b as a } from "./b.js"; ${b.replace("const b", "const c")} export const all = [a, c];`;
      const files = { "index.ts": reversed, "b.ts": "declare const DEV: number; export const b = DEV;" };
      assert.deepEqual((await run(files)).all, [7, expected]);
    });
  }

  await t.test("unless only types use them", () => {
    // Each of these is a type of its own.
    const brand = (name: string) =>
      `declare const brand: unique symbol; export type ${name} = string & { [brand]: true };`;
    const files = {
      "index.ts": 'export * from "./a.js"; export * from "./b.js";',
      "a.ts": brand("A"),
      "b.ts": brand("B"),
    };
    const { index } = build(files);
    assert.match(index, /const brand: unique symbol; type A = string & \{ \[brand\]: true \}/);
    assert.match(index, /const brand\$1: unique symbol; type B = string & \{ \[brand\$1\]: true \}/);
    assert.ok(build({ ...files, "b.ts": "declare const brand: 1; export type B = typeof brand;" }));
  });

  await t.test("but two declarations in one chunk are rejected", async () => {
    const declared = "declare const DEV: number;";
    const files = {
      "index.ts": `${declared} import { b } from "./b.js"; export const all = [DEV, b];`,
      "b.ts": `${declared} export const b = DEV;`,
    };
    assert.throws(() => build(files), /index\.ts: "DEV" is also declared in b\.ts, export the declaration there/);

    const index = files["index.ts"].replace(declared, "").replace("{ b }", "{ b, DEV }");
    assert.deepEqual((await run({ "index.ts": index, "b.ts": `export ${files["b.ts"]}` })).all, [7, 7]);
  });

  await t.test("but an alias of one that a local variable hides is rejected", () => {
    const files = {
      "index.ts": 'import { DEV as D } from "./b.js"; export function f(DEV: number) { return D + DEV; }',
      "b.ts": "export declare const DEV: number;",
    };
    assert.throws(() => build(files), /b\.ts: "DEV" is a global and cannot be renamed/);
  });
});

test("a declared value from another chunk", async (t) => {
  const entries = { index: "index.ts", plugin: "plugin.ts" };
  const shared = (declaration: string, use: string) => ({
    "index.ts": use,
    "plugin.ts": use,
    "env.ts": `export declare ${declaration};`,
  });

  const rejected = {
    "is rejected in code": "export const a = () => DEV;",
    "is rejected in typeof": 'export const a = typeof DEV !== "undefined";',
  };
  for (const [name, use] of Object.entries(rejected)) {
    await t.test(name, () => {
      const files = shared("const DEV: boolean", `import { DEV } from "./env.js"; ${use}`);
      assert.throws(
        () => build(files, entries),
        /index\.ts: "DEV" is only declared in env\.ts, which is not in the same output file: declare it here/,
      );
    });
  }

  await t.test("is rejected under its original name if it has an alias", () => {
    const use = 'import { DEV as D } from "./env.js"; export const a = () => D;';
    assert.throws(
      () => build(shared("const DEV: boolean", use), entries),
      /index\.ts: "DEV" is only declared in env\.ts, .*: declare it here instead of importing it, and use it instead of "D"$/,
    );
  });

  const accepted: Record<string, [string, string]> = {
    "works in a type": ["const DEV: boolean", 'import { DEV } from "./env.js"; export type A = typeof DEV;'],
    "works as the base of a declared class": [
      "const Base: new () => { x: 1 }",
      'import { Base } from "./env.js"; export declare class A extends Base {}',
    ],
    "works as the key of an abstract member": [
      "const key: unique symbol",
      'import { key } from "./env.js"; export abstract class A { abstract [key]: 1; }',
    ],
  };
  for (const [name, [declaration, use]] of Object.entries(accepted)) {
    await t.test(name, () => {
      assert.match(build(shared(declaration, use), entries).index, /import type \{ \w+ \} from "\.\/env\.js";/);
    });
  }

  await t.test("works if each chunk declares it", () => {
    const use = "declare const DEV: boolean; export const a = () => DEV;";
    assert.doesNotThrow(() => build({ "index.ts": use, "plugin.ts": use }, entries));
  });
});

test("new names do not clash with local variables", async (t) => {
  await t.test("when a suffix is taken", async () => {
    const { x, y } = await run({
      "index.ts": 'export * from "./a.js"; import { f } from "./b.js"; export const y = f(10);',
      "a.ts": "export const x = 1;",
      "b.ts": "const x = 2; export function f(x$1: number) { return x + x$1; }",
    });
    assert.deepEqual([x, y], [1, 12]);
  });

  await t.test("when an import has an alias because of them", async () => {
    const files = {
      "index.ts": `import { spring as createSpring } from "./spring.js"; import { sep as separator } from "node:path";
        export function inertia() { const spring = createSpring(); const sep = separator; return [spring, sep.length]; }`,
      "spring.ts": "export function spring() { return 1; }",
    };
    assert.deepEqual((await run(files)).inertia(), [1, 1]);
    // From another chunk, too.
    const output = build(
      { ...files, "other.ts": 'export { spring } from "./spring.js";' },
      { index: "index.ts", other: "other.ts" },
    );
    assert.deepEqual((await compile(output)()).inertia(), [1, 1]);
  });
});

test("names from infer do not hide outer ones in the condition", async (t) => {
  await t.test("when the outer name is renamed", () => {
    const { index } = build({
      "index.ts": 'export type { B } from "./b.js"; export type { A } from "./a.js";',
      "a.ts": "type Item = 1[]; export type A = Item extends (infer Item)[] ? Item : never;",
      "b.ts": "type Item = 2[]; export type B = Item extends (infer Item)[] ? Item : never;",
    });
    assert.match(index, /type Item = 2\[\];/);
    assert.match(index, /type Item\$1 = 1\[\];/);
    assert.match(index, /type A = Item\$1 extends \(infer Item\)\[\] \? Item : never;/);
  });

  await t.test("but values do not count", () => {
    const { index } = build({
      "index.ts": 'export { b } from "./b.js"; export type { A } from "./a.js";',
      "a.ts": "const Element = 1; export const a = Element; export type A = Element extends (infer Element)[] ? 1 : 2;",
      "b.ts": "const Element = 2; export const b = Element;",
    });
    // The global type.
    assert.match(index, /type A = Element extends/);
  });

  const cases: Record<string, [string, string]> = {
    "in the checked type": ["List extends (infer List)[] ? List : never", "Item extends (infer List)[] ? List : never"],
    "in the extends clause": [
      "1 extends [infer List, List] ? List : never",
      "1 extends [infer List, Item] ? List : never",
    ],
    "but do in their own constraint": [
      "1 extends [infer List extends { next: List }, infer B extends List] ? List : never",
      "1 extends [infer List extends { next: List }, infer B extends Item] ? List : never",
    ],
    "next to a parameter with the same name": [
      "(List: 1) => List extends (infer List)[] ? List : never",
      "(List: 1) => Item extends (infer List)[] ? List : never",
    ],
    "in nested conditions": [
      "(List extends infer List ? List : 1) extends infer List ? List : List",
      "(Item extends infer List ? List : 1) extends infer List ? List : Item",
    ],
  };
  for (const [name, [source, expected]] of Object.entries(cases)) {
    await t.test(name, () => {
      const { index } = build({
        "index.ts": `import type { Item as List } from "./a.js"; export type A = ${source};`,
        "a.ts": "export type Item = 1[];",
      });
      assert.ok(index.includes(`type A = ${expected};`), index);
    });
  }
});

test("destructured declarations are renamed", async () => {
  const result = await run({
    "index.ts": 'import { sum } from "./a.js"; const x = 10, y = 20, z = 30; export const all = [sum, x + y + z];',
    "a.ts":
      "const { x, y = 2, k: z } = { x: 1, k: 3 } as { x: number; y?: number; k: number }; export const sum = x + y + z;",
  });
  assert.deepEqual(result.all, [6, 60]);
});

test("an annotated declaration keeps its type when renamed", () => {
  const { index } = build({
    "index.ts": 'import { b } from "./a.js"; const value = 1; export const all = [b, value];',
    "a.ts": 'const value: string = "a"; export const b = value;',
  });
  assert.match(index, /const value: string = "a";/);
  assert.match(index, /const value\$1 = 1;/);
});

test("a class refers to itself by its new name", async () => {
  const result = await run({
    "index.ts":
      'import { Thing as A } from "./a.js"; import { Thing as B } from "./b.js"; export const all = [A.make(), B.make()];',
    "a.ts": 'export class Thing { name = "a"; static make() { return new Thing().name; } }',
    "b.ts": 'export class Thing { name = "b"; static make() { return new Thing().name; } }',
  });
  assert.deepEqual(result.all, ["a", "b"]);
});

test("opening and closing JSX tags are renamed together", () => {
  const { index } = build(
    {
      "index.tsx":
        'import { Item } from "./a.js"; import { Item as Other, ns } from "./b.js"; export const x = <Item><Other>1</Other><ns.X>2</ns.X></Item>;',
      "a.tsx": "export function Item(p: object) { return null; } const ns = 1;",
      "b.tsx": "export function Item(p: object) { return null; } export const ns = { X: Item };",
    },
    { index: "index.tsx" },
  );
  assert.match(index, /<Item><Item\$1>1<\/Item\$1><ns\$1\.X>2<\/ns\$1\.X><\/Item>/);
});

test("the React import in files with JSX", async (t) => {
  const entries = { index: "index.tsx" };

  await t.test("is kept as written", () => {
    const jsx = "export const a = <i />;";
    assert.match(
      build({ "index.tsx": `import * as React from "react"; ${jsx}` }, entries).index,
      /^import \* as React/,
    );
    assert.match(build({ "index.tsx": `import type React from "react"; ${jsx}` }, entries).index, /^import type React/);
  });

  await t.test("does not clash with the global React in types", () => {
    const { index } = build(
      {
        "index.tsx":
          'import * as React from "react"; import type { P } from "./types.js"; export const a = (p: P) => <i />;',
        "types.ts": "export type P = { children: React.ReactNode };",
      },
      entries,
    );
    assert.match(index, /^import \* as React from "react";/);
  });

  await t.test("cannot be renamed", () => {
    const files = {
      "index.tsx": 'import React from "react"; import { b } from "./b.js"; export const a = [<i />, b];',
      "b.tsx": 'import * as React from "react"; export const b = <b />;',
    };
    assert.throws(() => build(files, entries), /JSX needs "React", which is renamed/);
  });
});

test("a cycle that only types close does not affect the order", async (t) => {
  for (const statement of [
    'import type { B } from "./b.js";',
    'import { type B } from "./b.js";',
    'import { B } from "./b.js";',
  ]) {
    await t.test(statement, async () => {
      const result = await run({
        "index.ts": 'export { a } from "./a.js"; export { b } from "./b.js";',
        "a.ts": `${statement} export const a = 1; export type A = B;`,
        "b.ts": 'import { a } from "./a.js"; export const b = a + 1; export interface B {}',
      });
      assert.deepEqual({ ...result }, { a: 1, b: 2 });
    });
  }
});

test("values named only in types do not affect the order", async (t) => {
  const types = {
    typeof: "typeof b",
    "typeof a member": "typeof b.c",
    "typeof in an assertion": "ReturnType<() => typeof b>",
    "a computed key": "{ [b]: 1 }",
  };
  for (const [name, type] of Object.entries(types)) {
    await t.test(name, async () => {
      const result = await run({
        "index.ts": 'export { a } from "./a.js"; export { b } from "./b.js";',
        "a.ts": `import { b } from "./b.js"; export const a = 1; export type B = ${type}; export const f = (x: unknown) => x as B;`,
        "b.ts": 'import { a } from "./a.js"; export const b = a + 1;',
      });
      assert.deepEqual([result.a, result.b], [1, 2]);
    });
  }
});

test("declarations exported under their own name keep it before aliased ones", () => {
  const { index } = build({
    "a.ts": "export class Foo extends Error {}",
    "b.ts": "export class Foo extends Error {}",
    "index.ts": 'export { Foo as Bar } from "./b.js"; export { Foo } from "./a.js";',
  });
  assert.match(index, /export \{ Foo\$1 as Bar, Foo \};/);
});

test("exported constants do not take the names of classes and functions", async (t) => {
  await t.test("internal", () => {
    const { index } = build({
      "a.ts": "class Foo extends Error {} export function f() { throw new Foo(); }",
      "b.ts": "const Foo = 1; export { Foo as LIMIT };",
      "index.ts": 'export { f } from "./a.js"; export { LIMIT } from "./b.js";',
    });
    assert.match(index, /class Foo extends Error \{\}/);
    assert.match(index, /export \{ f, Foo\$1 as LIMIT \};/);
  });

  for (const declaration of [
    "class Foo {}",
    "function Foo() {}",
    "const Foo = () => {};",
    "const Foo = class {};",
    "const Foo = function () {} as () => void;",
  ]) {
    await t.test(declaration, async () => {
      const result = await run({
        "a.ts": "export const Foo = 1;",
        "b.ts": `export ${declaration}`,
        "index.ts": 'export { Foo as LIMIT } from "./a.js"; export { Foo as Bar } from "./b.js";',
      });
      assert.equal(result.LIMIT, 1);
      assert.equal(result.Bar.name, "Foo");
    });
  }
});

test("components exported under their own name keep it if JSX needs a capital letter", async (t) => {
  await t.test("unnamed default export", () => {
    const { index } = build({
      "button.tsx": "export default function () { return null; }",
      "app.tsx": 'import Button from "./button.js"; export function App() { return <Button />; }',
      "legacy.tsx": "export function Button() { return null; }",
      "index.ts":
        'export { App } from "./app.js"; export { Button as LegacyButton } from "./legacy.js"; export { default as Button } from "./button.js";',
    });
    assert.match(index, /export \{ App, Button\$1 as LegacyButton, Button \};/);
  });

  await t.test("export in lower case", () => {
    const { index } = build({
      "a.tsx": "export function button() { return null; }",
      "app.tsx": 'import { button as Button } from "./a.js"; export function App() { return <Button />; }',
      "b.tsx": "export function Button() { return null; }",
      "index.ts": 'export { App } from "./app.js"; export { button } from "./a.js"; export { Button } from "./b.js";',
    });
    assert.match(index, /export \{ App, Button\$1 as button, Button \};/);
  });
});

test("exported types do not take the names of internal values", () => {
  const { index } = build({
    "a.ts": "class NotFoundError extends Error {} export function fail(): never { throw new NotFoundError(); }",
    "b.ts": "export interface NotFoundError { code: number }",
    "index.ts": 'export { fail } from "./a.js"; export type { NotFoundError } from "./b.js";',
  });
  assert.match(index, /class NotFoundError extends Error \{\}/);
  assert.match(index, /interface NotFoundError\$1 \{/);
});

test("classes exported as types do not take the names of internal classes", () => {
  const { index } = build({
    "a.ts": "class E extends Error {} export function f() { throw new E(); }",
    "b.ts": "export class E extends Error {}",
    "index.ts": 'export { f } from "./a.js"; export type { E } from "./b.js";',
  });
  assert.match(index, /class E extends Error \{\} function f\(\) \{ throw new E\(\); \}/);
  assert.match(index, /class E\$1 extends Error \{\}/);
});

test("exported declarations keep their names in chunks that entries share", () => {
  const { lib } = build(
    {
      "index.ts": 'export { isMissing } from "./lib/a.js"; export { NotFoundError } from "./lib/b.js";',
      "other.ts": 'export { isMissing } from "./lib/a.js"; export { NotFoundError } from "./lib/b.js";',
      "lib/a.ts":
        "class NotFoundError extends Error {} export function isMissing(e: unknown) { return e instanceof NotFoundError; }",
      "lib/b.ts":
        'import { isMissing } from "./a.js"; export class NotFoundError extends Error {} export const check = isMissing;',
    },
    { index: "index.ts", other: "other.ts" },
  );
  assert.match(lib, /class NotFoundError\$1 extends Error \{\}/);
  assert.match(lib, /class NotFoundError extends Error \{\}/);
  assert.match(lib, /export \{ isMissing, NotFoundError \};/);
});

test("a default export of a variable keeps the value that it had", async (t) => {
  // Like in JavaScript, where `export { x as default }` follows the variable, but `export default x` does not.
  const cases: Record<string, [source: string, expected: number[]]> = {
    "in parentheses": ["let x = 1; export default (x); export function get() { x = 2; return x; }", [1, 2]],
    "reassigned by a function": ["let x = 1; export default x; export function get() { x += 1; return x; }", [1, 2]],
    "declared again": ["var x = 1; export default x; var x = 2; export const get = () => x;", [1, 2]],
    "exported under another name": ["let x = 1; export { x as default }; export const get = () => (x = 2);", [2, 2]],
  };
  for (const [name, [source, expected]] of Object.entries(cases)) {
    await t.test(name, async () => {
      const index =
        'import v, { get } from "./a.js"; const later = get(); export const all = [v, later]; export { default } from "./a.js";';
      const files = { "index.ts": index, "a.ts": source };
      const result = await run(files);
      assert.deepEqual([...result.all, result.default], [...expected, expected[0]]);
      // From another chunk, too.
      const output = build(
        { ...files, "other.ts": 'export { default } from "./a.js";' },
        { index: "index.ts", other: "other.ts" },
      );
      assert.deepEqual((await compile(output)()).all, expected);
    });
  }

  await t.test("but is not copied when that makes no difference", () => {
    for (const declaration of ["const x = 1;", "let x = 1;", "function x() {}", "class x {}", "interface x {}"]) {
      const { index } = build({
        "index.ts": 'export { default } from "./a.js";',
        "a.ts": `${declaration} export default x;`,
      });
      assert.match(index, /export \{ (type )?x as default \};/, declaration);
    }
  });
});

test("default exports get a valid name", async (t) => {
  const reserved = ["switch", "delete", "import", "await", "let", "static", "eval", "null"];
  for (const name of reserved) {
    await t.test(`${name}.ts`, async () => {
      const files = {
        "index.ts": `export { default } from "./${name}.js";`,
        [`${name}.ts`]: "export default Object.freeze({ a: 1 });",
      };
      assert.deepEqual((await run(files)).default, { a: 1 });
    });
  }

  await t.test("string.ts with a class", async () => {
    const files = {
      "index.ts": 'export { default } from "./string.js";',
      "string.ts": "export default class { a = 1 }",
    };
    assert.equal(new (await run(files)).default().a, 1);
    assert.doesNotMatch(build(files).index, /class string /);
  });

  await t.test("as a component", () => {
    const files = {
      "index.tsx": 'import Switch from "./switch.js"; export const a = <Switch />;',
      "switch.ts": "export default () => null;",
    };
    assert.match(build(files, { index: "index.tsx" }).index, /const Switch = .*<Switch \/>/s);
  });

  await t.test("from a package", () => {
    const { index } = build({ "index.ts": 'export { default } from "pkg/function";' });
    assert.match(index, /import function\$1 from "pkg\/function";\s*export \{ function\$1 as default \};/);
  });

  await t.test("on every overload", async () => {
    const make =
      "export default function (a: string): void; export default function (a: number): void; export default function (a: any) { return a; }";
    const files = { "index.ts": 'export { default } from "./make.js";', "make.ts": make };
    assert.equal(build(files).index.match(/function make \(a:/g)?.length, 3);
    assert.equal((await run(files)).default(5), 5);
  });
});

test("names written as strings", async (t) => {
  await t.test("in exports", async () => {
    const files = {
      "index.ts": 'const y = 1; export { y as "c-d", y as "e" }; export { "f g" } from "./a.js";',
      "a.ts": 'const z = 2; export { z as "f g" };',
    };
    const result = await run(files);
    assert.deepEqual([result["c-d"], result.e, result["f g"]], [1, 1, 2]);
    // From another chunk, too.
    const other = build(
      {
        ...files,
        "other.ts": 'import { "c-d" as y } from "./index.js"; export { "f g" } from "./a.js"; export const o = y;',
      },
      { index: "index.ts", other: "other.ts" },
    );
    const loaded = await compile(other)("other");
    assert.deepEqual([loaded.o, loaded["f g"]], [1, 2]);
  });

  await t.test("from packages", () => {
    const { index } = build({
      "index.ts":
        'import { "a-b" as x } from "pkg"; export { "c-d" } from "pkg"; export { "e-f" as g } from "pkg"; export const y = x;',
    });
    assert.match(index, /import \{ "a-b" as x, "c-d" as c_d, "e-f" as g \} from "pkg";/);
    assert.match(index, /export \{ c_d as "c-d", g, y \};/);
  });
});

test("statements do not merge when there are no semicolons", async (t) => {
  const make = 'export const make = function () { return "called" }';
  const name = '(make as any).displayName = "name"';

  await t.test("between modules", async () => {
    const result = await run({
      "index.ts": 'export { make } from "./make.js"\nexport { b } from "./b.js"',
      "make.ts": `${make} // comment`,
      "b.ts": `import { make } from "./make.js"\n// comment\n${name}\nexport const b = 1`,
    });
    assert.equal(result.make.displayName, "name");
  });

  await t.test("around a removed import", async (t) => {
    const files = { "a.ts": "export const a = 1" };
    for (const separator of ["\n", "; "]) {
      await t.test(JSON.stringify(separator), async () => {
        const index = `${make}\nimport { a } from "./a.js"${separator}${name}\nexport { a }`;
        const result = await run({ ...files, "index.ts": index });
        assert.equal(result.make.displayName, "name");
      });
    }
  });

  await t.test("and nothing is added when there are", () => {
    const { index } = build({
      "index.ts": `import { a } from "./a.js"; ${name}; ${make}; export { a };`,
      "a.ts": "export const a = 1;",
    });
    assert.doesNotMatch(index, /^;/m);
  });
});

test("generic arrow functions work next to JSX", async (t) => {
  const entries = { index: "index.tsx" };
  const index = 'export * from "./a.js"; export const b = () => <i />;';

  await t.test("with a comma after a single type parameter", async () => {
    const output = build(
      {
        "index.tsx": index,
        "a.ts": `export const all = [<T>(x: T) => x, <T = 1>(x: T) => x, <T,>(x: T) => x, <T extends 1>(x: T) => x, <T, U>(x: T) => x]
          .map((f) => f(1 as never)); export const later = async <T>(x: T) => x;`,
      },
      entries,
    );
    assert.match(output.index, /\[<T,>\(x: T\) => x, <T = 1,>.*, <T,>.*, <T extends 1>.*, <T, U>/);
    const { all, later } = await compile(output)();
    assert.deepEqual([...all, await later(1)], [1, 1, 1, 1, 1, 1]);
  });

  await t.test("but type assertions are rejected", () => {
    const files = { "index.tsx": index, "a.ts": "export const a = <number>1;" };
    assert.throws(() => build(files, entries), /a\.ts: type assertions like "<T>value" clash with JSX/);
    assert.match(build({ "index.ts": files["a.ts"] }).index, /<number>1/);
  });
});

test("imports of a folder do not load a file with the same name", async (t) => {
  const files = {
    "lib.ts": 'export const name = "file";',
    "lib/index.ts": 'export const name = "folder";',
    "lib/deep/index.ts": 'export const name = "deep";',
  };
  const cases = [
    { file: "lib/a.ts", source: ".", expected: "folder" },
    { file: "lib/a.ts", source: "./", expected: "folder" },
    { file: "lib/deep/a.ts", source: "..", expected: "folder" },
    { file: "lib/deep/a.ts", source: "../", expected: "folder" },
    { file: "a.ts", source: "./lib/", expected: "folder" },
    { file: "lib/a.ts", source: "./deep/.", expected: "deep" },
    { file: "a.ts", source: "./lib", expected: "file" },
    { file: "a.ts", source: "./lib.js", expected: "file" },
  ];
  for (const { file, source, expected } of cases) {
    await t.test(`"${source}" in ${file}`, async () => {
      const importer = { [file]: `export { name } from "${source}";`, "index.ts": `export * from "./${file}";` };
      assert.equal((await run({ ...files, ...importer })).name, expected);
    });
  }
});

test("names of files must match their case, even if the file system ignores it", async (t) => {
  const files = { "lib/state.ts": "export const s = {};", "lib/Index/index.ts": "export const i = 1;" };
  for (const source of ["./lib/State.js", "./Lib/state.js", "./lib/index", "./lib/Index/Index.js"]) {
    await t.test(source, () => {
      const index = `export { s } from "./lib/state.js"; export * from "${source}";`;
      assert.throws(
        () => build({ ...files, "index.ts": index }),
        (error: Error) => {
          return error.message.includes(`index.ts: cannot resolve "${source}"`);
        },
      );
    });
  }

  await t.test("from a folder next to it", () => {
    const other = { "other/a.ts": 'export * from "../Lib/state.js";', "index.ts": 'export * from "./other/a.js";' };
    assert.throws(() => build({ ...files, ...other }), /a\.ts: cannot resolve "\.\.\/Lib\/state\.js"/);
  });

  await t.test("but matching names are fine", () => {
    const index = 'export * from "./lib/state.js"; export * from "./lib/Index"; export * from "./caf\u00e9.js";';
    // Some file systems store accents as separate characters.
    const { index: text } = build({ ...files, "index.ts": index, "caf\u00e9.ts": "export const c = 1;" });
    assert.match(text, /export \{ s, i, c \};/);
  });
});

test("/// <reference> moves to the top of the chunk", async (t) => {
  const types = '/// <reference types="foo" />';
  const lib = '/// <reference lib="dom" />';

  await t.test("once, above everything but licenses", () => {
    const { index } = build({
      "index.ts": `/*! license */\n${types}\n"use client";\nimport { b } from "./b.js";\nexport const a = b;`,
      "b.ts": `${types}\n${lib}\nimport { sep } from "node:path";\nexport const b = sep;`,
    });
    assert.ok(index.startsWith(`/*! license */\n\n${types}\n${lib}\n\n"use client";\n\nimport `), index);
    assert.equal(index.match(/<reference/g)?.length, 2);
  });

  await t.test("with other attributes, in any order", () => {
    for (const attributes of ['types="foo" preserve="true"', "resolution-mode='import' types='foo'"]) {
      const comment = `/// <reference ${attributes} />`;
      assert.ok(build({ "index.ts": `${comment}\nexport const a = 1;` }).index.startsWith(`${comment}\n`), comment);
    }
  });

  await t.test("from a shared file that has nothing else", () => {
    const source = 'export * from "./shared.js";';
    const output = build(
      { "one.ts": source, "two.ts": source, "shared.ts": `${types}\nexport {};` },
      { one: "one.ts", two: "two.ts" },
    );
    assert.ok(output.shared.startsWith(types));
  });
});

test("/// <reference> with a path is rejected above all code", async (t) => {
  for (const attributes of ['path="./foo.d.ts"', 'types="./foo"', 'no-default-lib="true"', 'lib="dom" path="a.d.ts"']) {
    await t.test(attributes, () => {
      const files = { "index.ts": `/// <reference ${attributes} />\nexport const a = 1;` };
      assert.throws(() => build(files), /index\.ts: "\/\/\/ <reference .*" is not supported, only "types"/);
    });
  }

  await t.test("but not where TypeScript ignores it", () => {
    for (const comment of ['// <reference types="foo" />', 'export {};\n/// <reference types="foo" />']) {
      assert.doesNotThrow(() => build({ "index.ts": `${comment}\nexport const a = 1;` }), comment);
    }
  });
});

test("import.meta.env is rejected unless it is optional", () => {
  const rejected = [
    "const a = import.meta.env.DEV;",
    "const a = import.meta.env['DEV'];",
    "const a = import.meta?.env.DEV;",
    "const a = import.meta.env!.DEV;",
    "const a = import.meta.env;",
    "const { DEV } = import.meta.env;",
  ];
  for (const source of rejected) {
    assert.throws(() => build({ "index.ts": source }), /index\.ts: "import\.meta\.env" exists only in Vite/, source);
  }
  const accepted = [
    "const a = import.meta.env?.DEV;",
    "const a = import.meta.env?.['DEV'];",
    "const a = import.meta.url.length;",
    "const { url } = import.meta;",
    "const a = process.env.DEV;",
  ];
  for (const source of accepted) assert.ok(build({ "index.ts": source }).index.includes(source), source);
});

test("directives for a whole file are rejected", async (t) => {
  for (const directive of ["use cache", "use cache: remote", "use memo", "use no memo"]) {
    await t.test(directive, () => {
      const source = `"${directive}"; import { x } from "pkg"; export const f = () => x;`;
      assert.throws(() => build({ "index.ts": source }), {
        message: new RegExp(`index\\.ts: "${directive}" is not supported at the top of a file`),
      });
    });
  }

  await t.test("but not in functions", () => {
    const source = 'export async function f() { "use cache"; return 1; }';
    assert.match(build({ "index.ts": source }).index, /\{ "use cache"; return 1; \}/);
  });

  await t.test('but not "use strict"', () => {
    assert.doesNotThrow(() => build({ "index.ts": '"use strict"; export const a = 1;' }));
  });
});

test("@ts-nocheck is rejected, as it would apply to other modules", async (t) => {
  for (const comment of ["// @ts-nocheck", "//@ts-nocheck", "/// @ts-nocheck: why", "// @TS-NOCHECK because"]) {
    await t.test(comment, () => {
      const files = { "index.ts": 'export * from "./a.js";', "a.ts": `${comment}\nexport const a = 1;` };
      assert.throws(() => build(files), /a\.ts: "@ts-nocheck" comments are not supported/);
    });
  }

  await t.test("below an import that is removed", () => {
    const index = 'import { a } from "./a.js";\n// @ts-nocheck\nexport const b = a;';
    assert.throws(() => build({ "index.ts": index, "a.ts": "export const a = 1;" }), /index\.ts: "@ts-nocheck"/);
  });

  await t.test("but not where TypeScript ignores it", () => {
    for (const comment of ["/* @ts-nocheck */", "// see @ts-nocheck", "// @ts-nochecks", "// @ts-expect-error"]) {
      assert.doesNotThrow(() => build({ "index.ts": `${comment}\nexport const a = 1;` }), comment);
    }
  });
});
