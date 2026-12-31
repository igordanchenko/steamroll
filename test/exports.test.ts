import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { build, compile } from "./utils.ts";
import type { Files } from "./utils.ts";

const TWO = { index: "index.ts", plugin: "plugin.ts" };

test("a name that an entry does not export is rejected if another entry needs it", async (t) => {
  const files = {
    "index.ts": 'import { hidden } from "./a.js"; export const a = hidden;',
    "a.ts": "export const hidden = 1; export interface Hidden { h: 1 }",
    "plugin.ts": 'import { a } from "./index.js"; import { hidden } from "./a.js"; export const b = a + hidden;',
  };
  const cases: Record<string, [files: Files, message: string]> = {
    "a value": [
      {},
      'plugin.ts: "hidden" from "a.ts" is part of "index.js", but entry "index" does not export it: export it from index.ts, or do not use it here',
    ],
    "a type": [
      {
        "plugin.ts":
          'import { a } from "./index.js"; import type { Hidden } from "./a.js"; export const b = (h: Hidden) => a;',
      },
      'plugin.ts: "Hidden" from "a.ts" is part of "index.js"',
    ],
    "a name that the other entry passes on": [
      { "plugin.ts": 'import { a } from "./index.js"; export { hidden } from "./a.js"; export const b = a;' },
      'plugin.ts: "hidden" from "a.ts" is part of "index.js"',
    ],
    "a name that a file of the other entry needs": [
      {
        "plugin.ts": 'import { a } from "./index.js"; import { c } from "./c.js"; export const b = a + c;',
        "c.ts": 'import { hidden } from "./a.js"; export const c = hidden;',
      },
      'c.ts: "hidden" from "a.ts" is part of "index.js"',
    ],
    "a name of an entry that shares the chunk": [
      {
        "index.ts": 'import { b } from "./plugin.js"; export const a = () => b;',
        "plugin.ts": 'import { a } from "./index.js"; export const b = () => a;',
      },
      'plugin.ts: "b" from "plugin.ts" is part of "index.js", but entry "index" does not export it (entries that import each other share a file)',
    ],
  };
  for (const [name, [changes, message]] of Object.entries(cases)) {
    await t.test(name, () => {
      assert.throws(
        () => build({ ...files, ...changes }, TWO),
        (error: Error) => error.message.replaceAll(path.sep, "/").includes(`/${message}`),
      );
    });
  }

  await t.test("but not if the entry exports it, also under another name", async () => {
    const index = `${files["index.ts"]} export { hidden as shown } from "./a.js";`;
    const output = build({ ...files, "index.ts": index }, TWO);
    assert.deepEqual(Object.keys(output), ["index", "plugin"]);
    assert.match(output.plugin, /import \{ a, shown as hidden \} from "\.\/index\.js";/);
    const load = compile(output);
    assert.deepEqual(Object.keys(await load()), ["a", "shown"]);
    assert.equal((await load("plugin")).b, 2);
  });
});

test("export * from an extended module is rejected if it would pass on other types of its chunk", () => {
  const files = {
    "index.ts": 'export * from "./props.js"; export interface Index { i: 1 } export const index = 1;',
    "props.ts": "export interface Props { a: 1 }",
    "plugin.ts": `export { index } from "./index.js";
      declare module "./props.js" { interface Props { added?: Added } interface Added { z: 1 } }`,
    "other.ts": 'export { index } from "./index.js"; export * from "./props.js";',
  };
  const entries = { ...TWO, other: "other.ts" };
  assert.throws(
    () => build(files, entries),
    /other\.ts: "export \*" from props\.ts, which "declare module" extends, would also export Index from "index\.js"/,
  );

  const listed = files["other.ts"].replace("*", "type { Props }");
  assert.doesNotMatch(build({ ...files, "other.ts": listed }, entries).other, /\*/);
});
