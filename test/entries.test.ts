import assert from "node:assert/strict";
import { test } from "node:test";

import { readEntries } from "../src/entries.ts";
import { writeFiles } from "./utils.ts";

function read(exports: unknown, sources: string[] = ["src/index.ts"], src = "src", dist = "dist") {
  const files = Object.fromEntries(sources.map((file) => [file, ""]));
  return readEntries(writeFiles({ ...files, "package.json": JSON.stringify({ exports }) }), src, dist);
}

test("entries come from exports", () => {
  const exports = {
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    "./core": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    "./plugins/zoom": { import: { types: "./dist/plugins/zoom/index.d.ts", default: "./dist/plugins/zoom/index.js" } },
    "./button": ["./dist/button.js"],
    "./styles.css": "./dist/styles.css",
    "./themes/*.css": "./dist/themes/*.css",
    "./package.json": "./package.json",
    "./internal/*": null,
  };
  assert.deepEqual(read(exports, ["src/index.ts", "src/plugins/zoom/index.ts", "src/button.tsx"]), {
    index: "src/index.ts",
    "plugins/zoom/index": "src/plugins/zoom/index.ts",
    button: "src/button.tsx",
  });
});

test("exports can be a single file", () => {
  assert.deepEqual(read("./dist/index.js"), { index: "src/index.ts" });
});

test("the source and output folders can have other names", () => {
  assert.deepEqual(read("./build/esm/index.js", ["lib/index.ts"], "lib", "build/esm"), { index: "lib/index.ts" });
  assert.throws(() => read("./dist/index.js", ["lib/index.ts"], "lib", "build"), /only .* files in \.\/build\/ are/);
  assert.throws(() => read("./build/a.js", ["lib/index.ts"], "lib", "build"), /needs lib\/a\.ts or lib\/a\.tsx/);
});

test("unsupported exports are rejected", async (t) => {
  const cases: Record<string, [exports: unknown, message: RegExp]> = {
    "outside dist": ["./lib/index.js", /cannot build "\.\/lib\/index\.js"/],
    CommonJS: ["./dist/index.cjs", /cannot build "\.\/dist\/index\.cjs"/],
    pattern: [{ "./*": "./dist/*.js" }, /cannot build "\.\/dist\/\*\.js"/],
    "pattern without an extension": [
      { ".": "./dist/index.js", "./icons/*": "./dist/icons/*" },
      /cannot build "\.\/dist\/icons\/\*"/,
    ],
    "missing source": ["./dist/other.js", /"\.\/dist\/other\.js" needs src\/other\.ts or src\/other\.tsx/],
    "types for another file": [{ types: "./dist/types.d.ts", default: "./dist/index.js" }, /needs src\/types\.ts/],
    "no JavaScript": [{ "./styles.css": "./dist/styles.css" }, /"exports" has no JavaScript files/],
    "no exports": [undefined, /"exports" has no JavaScript files/],
  };
  for (const [name, [exports, message]] of Object.entries(cases)) {
    await t.test(name, () => {
      assert.throws(() => read(exports), message);
    });
  }
});
