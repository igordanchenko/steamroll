import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { CLI, createLibrary, MINIMAL_FILES, PLAIN_ENV, readOutput } from "./utils.ts";

function runCli(args: string[], cwd?: string) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env: PLAIN_ENV, encoding: "utf8" });
}

test("builds the library in the current folder or the given one", async (t) => {
  for (const given of [false, true]) {
    await t.test(given ? "the given one" : "the current folder", () => {
      const { root, outDir } = createLibrary(MINIMAL_FILES);
      const { status, stderr } = given ? runCli([root]) : runCli([], root);
      assert.equal(stderr, "");
      assert.equal(status, 0);
      assert.ok(fs.existsSync(path.join(outDir, "index.js")));
    });
  }
});

test("prints the output files", () => {
  const { root } = createLibrary({
    "src/index.ts": 'export { a } from "./a.js";\nexport { b } from "./b.js";',
    "src/plugin.ts": 'export { a as c } from "./a.js";\nexport { b as d } from "./b.js";',
    "src/a.ts": `export const a = "${"a".repeat(1200)}";`,
    "src/b.ts": '"use client";\nexport const b = 2;',
  });
  const { status, stdout } = runCli([root]);
  assert.equal(status, 0);
  assert.match(
    stdout,
    /^steamroll v\S+ building src\n✓ dist\/index\.js   +0\.\d\d kB\n✓ dist\/plugin\.js  +0\.\d\d kB\n✓ dist\/a\.js       1\.\d\d kB\n✓ dist\/b\.js       +0\.\d\d kB\nbuilt 2 entries and 2 chunks in (\d+ms|\d+\.\ds)\n$/,
  );
});

test("a failed build prints the error and exits with 1", () => {
  const { root } = createLibrary({ ...MINIMAL_FILES, "src/index.ts": 'export const a: number = "wrong";' });
  const { status, stdout, stderr } = runCli([root]);
  assert.equal(status, 1);
  assert.match(stdout, /^steamroll v\S+ building src\n$/);
  assert.match(stderr, /error TS2322[^]*\n✗ failed in (\d+ms|\d+\.\ds)\n$/);
});

test("folders and the file with compiler options can be changed", () => {
  const { root, outDir } = createLibrary({
    "package.json": '{ "type": "module", "exports": "./build/esm/index.js" }',
    "lib/index.ts": "export const a = (b?: { c: number }) => b?.c;",
    "tsconfig.build.json": '{ "extends": "./tsconfig.json", "compilerOptions": { "target": "ES2019" } }',
  });
  const { status, stdout, stderr } = runCli([root, "--src=./lib/", "--dist", "build/esm", "-p", "tsconfig.build.json"]);
  assert.equal(stderr, "");
  assert.equal(status, 0);
  assert.match(stdout, / building lib\n✓ build\/esm\/index\.js /);
  assert.doesNotMatch(readOutput(root, "build/esm/index.js"), /b\?\.c/);
  assert.ok(!fs.existsSync(outDir));
});

test("prints the usage", async (t) => {
  for (const option of ["--help", "-h"]) {
    await t.test(option, () => {
      const { status, stdout, stderr } = runCli([option]);
      assert.equal(stderr, "");
      assert.equal(status, 0);
      assert.match(stdout, /^Usage: steamroll /);
      for (const name of ["src", "dist", "project", "watch", "help", "version"]) {
        assert.match(stdout, new RegExp(`^  (-\\w, )?--${name} `, "m"));
      }
    });
  }
});

test("prints the version", async (t) => {
  const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const option of ["--version", "-v"]) {
    await t.test(option, () => {
      const { status, stdout, stderr } = runCli([option]);
      assert.equal(stderr, "");
      assert.equal(status, 0);
      assert.equal(stdout, `${version}\n`);
    });
  }
});

test("wrong arguments are rejected", async (t) => {
  const cases: Record<string, [args: string[], message: RegExp]> = {
    "unknown option": [["--wat"], /'--wat'/],
    "two folders": [["one", "two"], /one, two/],
  };
  for (const [name, [args, message]] of Object.entries(cases)) {
    await t.test(name, () => {
      const { status, stderr } = runCli(args);
      assert.equal(status, 1);
      assert.match(stderr, message);
    });
  }
});

test("folders outside the library, or inside each other, are rejected", async (t) => {
  const { root } = createLibrary(MINIMAL_FILES);
  const outside = /^--(src|dist) must be a folder inside the library root/;
  const nested = /^--src and --dist must be separate folders/;
  const cases = {
    "--src=.": outside,
    "--dist=../dist": outside,
    "--dist=..": outside,
    "--dist=src/dist": nested,
    "--src=dist/src": nested,
    "--dist=Src": nested,
  };
  for (const [option, message] of Object.entries(cases)) {
    await t.test(option, () => {
      const { status, stderr } = runCli([root, option]);
      assert.equal(status, 1);
      assert.match(stderr, message);
    });
  }
});
