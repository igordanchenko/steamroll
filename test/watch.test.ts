import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { CLI, createLibrary, leftovers, MINIMAL_FILES, PLAIN_ENV, readOutput } from "./utils.ts";

async function waitFor(condition: () => boolean, what: () => string) {
  for (const deadline = Date.now() + 10_000; !condition(); await sleep(20)) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what()}`);
  }
}

/** Waits for the exit, as Windows cannot remove the working folder of a running process. */
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, "exit");
  child.kill("SIGKILL");
  await exit;
}

/** Starts watch mode; `next` waits for output that was not matched yet. */
function startWatching(root: string, args: string[] = []) {
  const child = spawn(process.execPath, [CLI, "-w", ...args], { cwd: root, env: PLAIN_ENV });
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));
  const next = async (pattern: RegExp) => {
    await waitFor(
      () => pattern.test(output) || child.exitCode !== null,
      () => `${pattern} in: ${output}`,
    );
    assert.match(output, pattern);
    output = "";
  };
  const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
  return { child, next, write };
}

test("watch mode rebuilds after changes and survives errors", async (t) => {
  const { root, outDir } = createLibrary(MINIMAL_FILES);
  const { child, next, write } = startWatching(root);
  t.after(() => stop(child));
  const outputHas = (file: string, text: string) =>
    waitFor(
      () => fs.existsSync(path.join(outDir, file)) && readOutput(outDir, file).includes(text),
      () => `${text} in ${file}`,
    );

  await next(/built in[^]*\nready\n/);
  write("src/index.ts", 'export const a: number = "wrong";');
  await next(/error TS2322[^]*✗ failed in/);
  await outputHas("index.js", "a = 1");

  fs.mkdirSync(path.join(root, "src/lib"));
  write("src/lib/b.ts", "export const b = 2;");
  write("src/index.ts", 'export { b } from "./lib/b.js";');
  await outputHas("index.js", "b = 2");
  write("src/lib/b.ts", "export const b = 3;");
  await outputHas("index.js", "b = 3");

  // Does not start a build, but the next one uses it.
  write(
    "package.json",
    JSON.stringify({ type: "module", exports: { ".": "./dist/index.js", "./extra": "./dist/extra.js" } }),
  );
  write("src/extra.ts", "export const extra = 4;");
  await outputHas("extra.js", "extra = 4");
});

test("watch mode uses other folders and another file with compiler options", async (t) => {
  const { root } = createLibrary({
    "package.json": '{ "type": "module", "exports": "./build/index.js" }',
    "lib/index.ts": "export const a = (b) => b;",
    "config/build.json": '{ "extends": "../tsconfig.json", "compilerOptions": { "noImplicitAny": false } }',
  });
  const { child, next, write } = startWatching(root, ["--src=lib", "--dist=build", "-p", "config/build.json"]);
  t.after(() => stop(child));

  await next(/ watching lib\n✓ build\/index\.js[^]*built in[^]*\nready\n/);
  write("lib/index.ts", "export const a: number = (b) => b;");
  await next(/error TS2322[^]*✗ failed in/);
});

test("watch mode prints the output files again only when they change", async (t) => {
  const { root } = createLibrary({ ...MINIMAL_FILES, "src/shared.ts": "export const shared = 1;" });
  const { child, next, write } = startWatching(root);
  t.after(() => stop(child));

  await next(/ watching src\n✓ dist\/index\.js[^]*✓ dist\/plugin\.js[^]*built in[^]*\nready\n/);
  write("src/index.ts", 'export { shared } from "./shared.js";');
  await next(/^✓ rebuilt dist in \S+\n$/);
  write("src/plugin.ts", 'export { shared } from "./shared.js";');
  await next(/^✓ dist\/index\.js[^]*✓ dist\/shared\.js[^]*\n✓ rebuilt dist in \S+\n$/);
});

// On Windows, `kill` ends the process at once, without running its signal handlers.
const skip = process.platform === "win32" && "signals cannot be sent to a process on Windows";

test("stopping watch mode during a build leaves no temporary folder", { skip }, async (t) => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    await t.test(signal, async (t) => {
      const { root } = createLibrary(MINIMAL_FILES);
      const { child } = startWatching(root);
      t.after(() => stop(child));
      const exit = once(child, "exit");
      await waitFor(
        () => leftovers(root).length > 0,
        () => "a build to start",
      );
      child.kill(signal);
      assert.deepEqual(await exit, [0, null]);
      assert.deepEqual(leftovers(root), []);
    });
  }
});

test("watch mode exits if the source folder does not exist", async (t) => {
  const { root } = createLibrary(MINIMAL_FILES);
  const { child, next } = startWatching(root, ["--src=nope"]);
  t.after(() => stop(child));
  await waitFor(
    () => child.exitCode !== null,
    () => "the exit",
  );
  assert.equal(child.exitCode, 1);
  await next(/ENOENT.*nope/);
});
