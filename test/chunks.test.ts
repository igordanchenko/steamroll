import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { commonDirectory } from "../src/flatten.ts";
import { build, compile } from "./utils.ts";
import type { Files } from "./utils.ts";

const TWO = { one: "one.ts", two: "two.ts" };

/** Two entries with the same source, so that everything they import is shared. */
function shared(source: string, files: Files) {
  return { "one.ts": `${source}\nexport const one = 1;`, "two.ts": `${source}\nexport const two = 2;`, ...files };
}

function chunkNames(files: Files, entries: Files = TWO) {
  return Object.keys(build(files, entries)).sort();
}

test("a module used by one entry joins its chunk", async () => {
  const output = build({
    "index.ts": 'import { a } from "./a.js"; export const b = a + 1;',
    "a.ts": "export const a = 1;",
  });
  assert.deepEqual(Object.keys(output), ["index"]);
  assert.equal((await compile(output)()).b, 2);
});

test("a shared folder becomes one chunk", async () => {
  const output = build(
    shared('export { x, y } from "./utils/index.js";', {
      "utils/index.ts": 'export * from "./x.js"; export * from "./deep/y.js";',
      "utils/x.ts": "export const x = 1;",
      "utils/deep/y.ts": "export const y = 2;",
    }),
    TWO,
  );
  assert.deepEqual(Object.keys(output).sort(), ["one", "two", "utils"]);
  const load = compile(output);
  assert.deepEqual({ ...(await load("one")) }, { one: 1, x: 1, y: 2 });
  assert.deepEqual({ ...(await load("two")) }, { two: 2, x: 1, y: 2 });
});

test("a shared folder is split when its parts do not import each other", async (t) => {
  const use = 'export { a } from "./lib/a/a.js"; export { b } from "./lib/b.js";';
  const files = {
    "lib/a/a.ts": 'import { helper } from "./helper.js"; export const a = helper;',
    "lib/a/helper.ts": "export const helper = 1;",
    "lib/b.ts": "export const b = 2;",
  };

  await t.test("into subfolders and files", async () => {
    const output = build(shared(use, files), TWO);
    assert.deepEqual(Object.keys(output).sort(), ["lib/a", "lib/b", "one", "two"]);
    assert.deepEqual({ ...(await compile(output)("one")) }, { a: 1, b: 2, one: 1 });
  });

  await t.test("unless some of them do", () => {
    const linked = { ...files, "lib/c.ts": 'import { b } from "./b.js"; export const c = b;' };
    assert.deepEqual(chunkNames(shared(`${use} export { c } from "./lib/c.js";`, linked)), ["lib", "one", "two"]);
  });

  await t.test("unless a folder above ties them together", () => {
    const nested = {
      "top/main.ts": 'export * from "./lib/a.js"; export * from "./lib/b.js";',
      "top/lib/a.ts": "export const a = 1;",
      "top/lib/b.ts": "export const b = 2;",
    };
    assert.deepEqual(chunkNames(shared('export * from "./top/main.js";', nested)), ["one", "top", "two"]);
  });
});

test("a partly shared folder falls back to files", () => {
  const files = {
    "one.ts": 'export { x } from "./utils/x.js"; export { y } from "./utils/y.js";',
    "two.ts": 'export { x } from "./utils/x.js";',
    "utils/x.ts": "export const x = 1;",
    "utils/y.ts": "export const y = 1;",
  };
  assert.deepEqual(chunkNames(files), ["one", "two", "utils/x"]);
});

test("chunks run in the order of the source", async (t) => {
  const key = "steamrollLoadOrder";
  t.after(() => Reflect.deleteProperty(globalThis, key));
  const modules = Object.fromEntries(
    ["first", "second", "third"].map((name) => [
      `${name}.ts`,
      `export const ${name} = (Reflect.get(globalThis, "${key}") as string[]).push("${name}");`,
    ]),
  );
  const cases: Files = {
    "imports used in another order":
      'import { first } from "./first.js"; import { second } from "./second.js"; import { third } from "./third.js"; export const x = [third, second, first];',
    "re-exports before imports":
      'export { first } from "./first.js"; import { second } from "./second.js"; export { third } from "./third.js"; export const x = second;',
    "imports of other modules in the chunk":
      'import { own } from "./own.js"; import { third } from "./third.js"; export const x = [third, own];',
    "an import before another module in the chunk":
      'import { first } from "./first.js"; import { rest } from "./rest.js"; export const x = [first, rest];',
  };
  const rest =
    'import { second } from "./second.js"; import { third } from "./third.js"; export const rest = [second, third];';
  const own =
    'import { first } from "./first.js"; import { second } from "./second.js"; export const own = [second, first];';
  // Loads the chunks in the opposite order, and comes first, so it must not decide the order for others.
  const other =
    'import { third } from "./third.js"; import { second } from "./second.js"; import { first } from "./first.js"; export const other = [first, second, third];';

  for (const [name, source] of Object.entries(cases)) {
    await t.test(name, async () => {
      const files = { ...modules, "own.ts": own, "rest.ts": rest, "one.ts": other, "two.ts": source };
      const load = compile(build(files, TWO));
      Reflect.set(globalThis, key, []);
      await load("two");
      assert.deepEqual(Reflect.get(globalThis, key), ["first", "second", "third"]);
    });
  }
});

function cycle(typeOnly: boolean) {
  return shared('export { a } from "./left/a.js";', {
    "left/a.ts": 'import { b } from "../right/b.js"; import { c } from "./c.js"; export const a = b * c;',
    "right/b.ts": typeOnly
      ? 'import type { C } from "../left/c.js"; export const b: C = 1;'
      : 'import { c } from "../left/c.js"; export const b = c;',
    "left/c.ts": "export type C = number; export const c = 1;",
  });
}

test("chunks that import each other are rejected", () => {
  assert.throws(() => build(cycle(false), TWO), {
    message: "chunks import each other:\n  left -> right (left/a.ts)\n  right -> left (right/b.ts)",
  });
});

test("a type-only cycle between chunks is fine", async () => {
  const output = build(cycle(true), TWO);
  assert.deepEqual(Object.keys(output).sort(), ["left", "one", "right", "two"]);
  assert.equal((await compile(output)("one")).a, 1);
});

test("type-only imports do not merge chunks", async (t) => {
  await t.test("when shared code uses a type of an entry", async () => {
    const files = {
      "index.ts":
        'import { helper } from "./internal.js"; export interface Config { a: 1 } export const index = helper;',
      "internal.ts": 'import type { Config } from "./index.js"; export const helper = 1; export type Options = Config;',
      "plugin.ts": 'import { helper } from "./internal.js"; export const plugin = helper;',
    };
    const output = build(files, { index: "index.ts", internal: "internal.ts", plugin: "plugin.ts" });
    assert.match(output.index, /export \{ type Config, index \};/);
    assert.match(output.internal, /import type \{ Config \} from "\.\/index\.js";/);
    const load = compile(output);
    assert.deepEqual(Object.keys(await load()), ["index"]);
    assert.deepEqual(Object.keys(await load("plugin")), ["plugin"]);
  });

  await t.test("when an entry uses a type of a module that another one runs", () => {
    const files = {
      "index.ts": 'export { run, type Props } from "./run.js";',
      "run.ts": "export interface Props { a: 1 } export const run = 1;",
      "plugin.ts": 'import type { Props } from "./run.js"; export const plugin = (props: Props) => 1;',
    };
    const output = build(files, { index: "index.ts", plugin: "plugin.ts" });
    assert.deepEqual(Object.keys(output).sort(), ["index", "plugin"]);
    assert.match(output.index, /const run = 1;/);
  });

  await t.test("when files in a folder share only types", () => {
    const files = {
      "one.ts": 'export * from "./lib/a.js"; export * from "./lib/b.js";',
      "two.ts": 'export * from "./lib/a.js"; export * from "./lib/b.js";',
      "lib/a.ts": 'import type { T } from "./types.js"; export const a: T = 1;',
      "lib/b.ts": 'import type { T } from "./types.js"; export const b: T = 1;',
      "lib/types.ts": "export type T = 1;",
    };
    assert.deepEqual(chunkNames(files), ["lib/a", "lib/b", "lib/types", "one", "two"]);
  });
});

test("types do not load other chunks at run time", async () => {
  // `left` would load `right` too early if the import of its type were kept.
  const files = shared(
    'export { base } from "./left/x.js"; export { derived } from "./right/x.js"; export type { T } from "./t.js";',
    {
      "left/x.ts": 'import type { B } from "../right/x.js"; export const base: B = 1;',
      "right/x.ts": 'import { base } from "../left/x.js"; export type B = number; export const derived = base + 1;',
      "t.ts": "export type T = string;",
    },
  );
  const output = build(files, TWO);
  assert.match(output.one, /export type \{ T \} from "\.\/t\.js";/);
  assert.equal((await compile(output)("one")).derived, 2);
});

test("shared modules that only re-export produce no output", async () => {
  const output = build(
    {
      "one.ts": 'export { x } from "./utils/index.js"; export { y } from "./utils/y.js";',
      "two.ts": 'export { x } from "./utils/index.js";',
      "utils/index.ts": 'export * from "./x.js";',
      "utils/x.ts": "export const x = 1;",
      "utils/y.ts": "export const y = 2;",
    },
    TWO,
  );
  assert.deepEqual(Object.keys(output).sort(), ["one", "two", "utils/x"]);
  assert.deepEqual({ ...(await compile(output)("one")) }, { x: 1, y: 2 });
});

test("chunks in nested folders import each other by relative path", async () => {
  const output = build(
    {
      "index.ts": 'export { a } from "./lib/a.js";',
      "plugins/p/index.ts": 'import { a } from "../../lib/a.js"; export const p = a + 1;',
      "lib/a.ts": "export const a = 1;",
    },
    { index: "index.ts", "plugins/p/index": "plugins/p/index.ts" },
  );
  assert.match(output["plugins/p/index"], /from "\.\.\/\.\.\/lib\.js"/);
  assert.equal((await compile(output)("plugins/p/index")).p, 2);
});

test("an entry can have the name of a folder", async (t) => {
  const files = {
    "index.ts": 'export { Button } from "./button/Button.js";',
    "button.ts": 'export * from "./button/Button.js";',
    "button/Button.ts": 'import { useX } from "./useX.js"; export const Button = () => useX();',
    "button/useX.ts": "export const useX = () => 1;",
  };
  const entries = { index: "index.ts", button: "button.ts" };

  await t.test("when several entries share the folder", async () => {
    const output = build(files, entries);
    assert.deepEqual(Object.keys(output).sort(), ["button", "button/index", "index"]);
    const load = compile(output);
    assert.equal((await load("button")).Button(), 1);
    assert.equal((await load("index")).Button, (await load("button")).Button);
  });

  await t.test("when only the folder is client code", () => {
    const client = {
      ...files,
      "index.ts": "export const index = 1;",
      "button/Button.ts": `"use client"; ${files["button/Button.ts"]}`,
    };
    const output = build(client, entries);
    assert.deepEqual(Object.keys(output).sort(), ["button", "button/index", "index"]);
    assert.match(output["button/index"], /^"use client";/);
    assert.doesNotMatch(output.button, /"use client"/);
  });

  await t.test("when files in the folder import each other", async () => {
    const cyclic = {
      ...files,
      "button/useX.ts": 'import { Button } from "./Button.js"; export const useX = () => typeof Button;',
    };
    assert.equal((await compile(build(cyclic, entries))("button")).Button(), "function");
  });

  await t.test("when the names differ only in case", () => {
    const output = build(files, { index: "index.ts", Button: "button.ts" });
    assert.deepEqual(Object.keys(output).sort(), ["Button", "button/index", "index"]);
  });
});

test("name clashes are rejected", async (t) => {
  const folder = { "utils/x.ts": "export const x = 1;", "utils/y.ts": "export const y = 1;" };
  const useBoth = 'export { x } from "./utils/x.js"; export { z } from "./other.js";';

  await t.test("file and folder", () => {
    const files = shared(useBoth.replace("other", "utils"), { ...folder, "utils.ts": "export const z = 1;" });
    assert.throws(
      () => build(files, TWO),
      /"utils\.js" would be written twice: for folder "utils" and for file "utils\.ts"/,
    );
  });

  await t.test("names that differ only in case", () => {
    const files = shared(useBoth.replace("other", "Utils"), { ...folder, "Utils.ts": "export const z = 1;" });
    assert.throws(() => build(files, TWO), /would be written twice/);
  });
});

test("two entries that import each other", async () => {
  const output = build(
    {
      "one.ts":
        'import { two } from "./two.js"; export const one = () => two; export const shared = {}; export * from "./two.js";',
      "two.ts":
        'import { shared } from "./one.js"; export const two = () => shared; const hidden = 1; export { hidden as h };',
    },
    TWO,
  );
  const load = compile(output);
  const [one, two] = [await load("one"), await load("two")];
  assert.deepEqual(Object.keys(two), ["h", "two"]);
  assert.equal(one.one(), two.two);
  assert.equal(two.two(), one.shared);
});

test("two entries with the same source", async () => {
  const files = { "index.ts": "export const a = {}; export type T = string; export default a;" };
  const output = build(files, { index: "index.ts", core: "index.ts" });
  assert.match(output.core, /type T/);
  const load = compile(output);
  const [index, core] = [await load("index"), await load("core")];
  assert.deepEqual(Object.keys(core), ["a", "default"]);
  assert.equal(core.a, index.a);
  assert.equal(core.default, index.a);
});

test("entries in one chunk can re-export from a shared chunk", async () => {
  const output = build(
    {
      "one.ts": 'import { two } from "./two.js"; export { two }; export const one = () => two;',
      "two.ts": 'import { one } from "./one.js"; export { x } from "./x.js"; export const two = () => one;',
      "three.ts": 'export { x } from "./x.js";',
      "x.ts": "export const x = {};",
    },
    { ...TWO, three: "three.ts" },
  );
  const load = compile(output);
  assert.deepEqual(Object.keys(await load("two")), ["two", "x"]);
  assert.equal((await load("two")).x, (await load("three")).x);
});

test("values that chunks name only in types do not make them import each other", async () => {
  const output = build(
    {
      "index.ts": 'export * from "./x/a.js"; export * from "./y/b.js";',
      "plugin.ts": 'export * from "./x/a.js"; export * from "./y/b.js";',
      "x/a.ts": 'import { b } from "../y/b.js"; export const a = 1; export type B = typeof b;',
      "y/b.ts": 'import { a } from "../x/a.js"; export const b = a + 1;',
      "other.ts": 'export * from "./y/b.js";',
    },
    { index: "index.ts", plugin: "plugin.ts", other: "other.ts" },
  );
  assert.equal((await compile(output)("other")).b, 2);
});

test("types that an earlier entry uses do not affect the order", async () => {
  const load = compile(
    build(
      {
        "index.ts": 'import type { B } from "./b.js"; export type X = B; export const index = 1;',
        "plugin.ts": 'export { a } from "./a.js"; export type { B } from "./b.js";',
        "a.ts": 'import { b } from "./b.js"; export const a = b + 1; export function fa() { return a; }',
        "b.ts": 'import { fa } from "./a.js"; export const b = 1; export type B = number; export const g = () => fa();',
      },
      { index: "index.ts", plugin: "plugin.ts" },
    ),
  );
  assert.equal((await load("plugin")).a, 2);
});

test("cycles through the implicit use of React in JSX are rejected", () => {
  const files = shared('export { b } from "./right/b.js"; export { a } from "./left/a.js";', {
    "left/a.tsx": 'import { React } from "../right/react.js"; import { c } from "./c.js"; export const a = [<p />, c];',
    "left/c.ts": "export const c = 1;",
    "right/b.ts": 'import { React } from "./react.js"; import { c } from "../left/c.js"; export const b = [React, c];',
    "right/react.ts": "export const React = { createElement: (type: string) => type };",
  });
  assert.throws(() => build(files, TWO), {
    message: "chunks import each other:\n  right -> left (right/b.ts)\n  left -> right (left/a.tsx)",
  });
});

test("an empty export is added only when an entry has no other exports", () => {
  const entries = { index: "index.ts", plugin: "plugin.ts" };
  const output = build(
    { "index.ts": 'export { a } from "./shared.js";', "plugin.ts": "export {};", "shared.ts": "export const a = 1;" },
    entries,
  );
  assert.doesNotMatch(output.index, /export \{\};/);
  assert.match(output.plugin, /export \{\};/);
});

test("a chunk with the same name as a folder around the file that imports it", async () => {
  const output = build(
    {
      "index.ts": 'export { a } from "./utils.js";',
      "utils.ts": "export const a = 1;",
      "utils/index.ts": 'import { a } from "../utils.js"; export const b = a + 1;',
      "utils/deep/index.ts": 'import { a } from "../../utils.js"; export const c = a + 2;',
    },
    { index: "index.ts", "utils/index": "utils/index.ts", "utils/deep/index": "utils/deep/index.ts" },
  );
  assert.match(output["utils/index"], /from "\.\.\/utils\.js"/);
  assert.match(output["utils/deep/index"], /from "\.\.\/\.\.\/utils\.js"/);
  assert.equal((await compile(output)("utils/index")).b, 2);
  assert.equal((await compile(output)("utils/deep/index")).c, 3);
});

test("folders with a dot at the start of the name", async () => {
  const output = build(
    shared('export * from "./.x/a.js"; export * from "./.x/b.js";', {
      ".x/a.ts": "export const a = 1;",
      ".x/b.ts": 'export { a as b } from "./a.js";',
    }),
    TWO,
  );
  assert.match(output.one, /from "\.\/\.x[^"]*\.js";/);
  assert.equal((await compile(output)("one")).a, 1);
});

test("the folder that all files share", () => {
  const find = (...files: string[]) => commonDirectory(files.map((file) => path.resolve(file)));
  assert.equal(find("/lib/src/a.ts", "/lib/src/b/c.ts"), path.resolve("/lib/src"));
  assert.equal(find("/lib/src/a.ts", "/lib/src-other/b.ts"), path.resolve("/lib"));
  assert.equal(find("/app/src/a.ts", "/shared/b.ts"), path.resolve("/"));
  assert.equal(find("/a.ts", "/shared/b.ts"), path.resolve("/"));
});
