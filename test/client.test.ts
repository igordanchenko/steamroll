import assert from "node:assert/strict";
import { test } from "node:test";

import { build, compile } from "./utils.ts";
import type { Files } from "./utils.ts";

const CLIENT = '"use client";\n';

/** Output names, with the ones that start with the directive marked. */
function summarize(output: Files) {
  return Object.entries(output)
    .map(([name, text]) => (text.startsWith(CLIENT) ? `${name} (client)` : name))
    .sort();
}

test("client modules leave the entry that re-exports them", async () => {
  const output = build({
    "index.ts": 'export { Button } from "./Button.js"; export function compute() { return 1; }',
    "Button.ts": `${CLIENT}export const Button = "button";`,
  });
  assert.deepEqual(summarize(output), ["Button (client)", "index"]);
  const { Button, compute } = await compile(output)();
  assert.deepEqual([Button, compute()], ["button", 1]);
});

test("modules reached only through client code are client code", () => {
  const output = build({
    "index.ts": 'export { Button } from "./ui/Button.js";',
    "ui/Button.ts": `${CLIENT}import { useThing } from "./useThing.js"; export const Button = useThing;`,
    "ui/useThing.ts": "export const useThing = 1;",
  });
  assert.deepEqual(summarize(output), ["index", "ui (client)"]);
});

test("modules used by both sides get their own unmarked chunk", async () => {
  const output = build({
    "index.ts": 'export { Button } from "./Button.js"; export { helper } from "./helper.js"; export const own = 1;',
    "Button.ts": `${CLIENT}import { helper } from "./helper.js"; export const Button = [helper];`,
    "helper.ts": "export const helper = {};",
  });
  assert.deepEqual(summarize(output), ["Button (client)", "helper", "index"]);
  const { Button, helper } = await compile(output)();
  assert.equal(Button[0], helper);
});

test("a module is server code if any entry reaches it without the directive", () => {
  const output = build(
    {
      "index.ts": 'export { Button } from "./Button.js";',
      "server.ts": 'export { layout } from "./layout.js";',
      "Button.ts": `${CLIENT}import { layout } from "./layout.js"; export const Button = layout;`,
      "layout.ts": "export const layout = 1;",
    },
    { index: "index.ts", server: "server.ts" },
  );
  assert.deepEqual(summarize(output), ["Button (client)", "index", "layout", "server"]);
});

test("an entry with the directive stays one marked chunk", () => {
  const output = build(
    {
      "index.ts": `${CLIENT}import { a } from "./a.js"; export const b = a;`,
      "a.ts": `${CLIENT}export const a = 1;`,
      "plugin.ts": 'import { b } from "./index.js"; export const plugin = b;',
    },
    { index: "index.ts", plugin: "plugin.ts" },
  );
  assert.deepEqual(summarize(output), ["index (client)", "plugin"]);
  assert.equal(output.index.match(/use client/g)?.length, 1);
});

test("entries that share a client chunk all keep the directive", async (t) => {
  const shared = {
    "server.ts": 'export { SIZE } from "./Button.js";',
    "Button.ts": "export const SIZE = 1; export const Button = () => SIZE;",
  };

  await t.test("when they import each other", () => {
    const entry = (own: string, other: string) =>
      `${CLIENT}import { ${other} } from "./${other}.js"; export { ${other} }; export { Button } from "./Button.js";
        export const ${own} = () => ${other};`;
    const files = { ...shared, "index.ts": entry("index", "core"), "core.ts": entry("core", "index") };
    const output = build(files, { index: "index.ts", core: "core.ts", server: "server.ts" });
    assert.deepEqual(summarize(output), ["Button", "core (client)", "index (client)", "server"]);
  });

  await t.test("when they have the same source", () => {
    const files = { ...shared, "index.ts": `${CLIENT}export { Button } from "./Button.js";` };
    const output = build(files, { index: "index.ts", core: "index.ts", server: "server.ts" });
    assert.deepEqual(summarize(output), ["Button", "core (client)", "index (client)", "server"]);
  });

  await t.test("but not entries without it", () => {
    const files = { ...shared, "index.ts": 'export { Button } from "./Button.js";' };
    const output = build(files, { index: "index.ts", core: "index.ts", server: "server.ts" });
    assert.deepEqual(summarize(output), ["Button", "core", "index", "server"]);
  });
});

test("without directives nothing is marked or split", () => {
  const output = build({ "index.ts": 'export { a } from "./a.js";', "a.ts": "export const a = 1;" });
  assert.deepEqual(summarize(output), ["index"]);
});

test("the directive comes before imports", () => {
  const { index } = build({
    "index.ts": `// comment\n${CLIENT}import { sep } from "node:path"; export const a = sep;`,
  });
  assert.match(index, /^"use client";\n\nimport \{ sep \} from "node:path";/);
});

test("types that server code uses do not make a module server code", () => {
  const output = build({
    "index.ts": 'import type { Props } from "./parts.js"; export { Button } from "./Button.js"; export type P = Props;',
    "Button.ts": `${CLIENT}import { part } from "./parts.js"; export const Button = part;`,
    "parts.ts": "export interface Props { a: 1 } export const part = 1;",
  });
  assert.deepEqual(summarize(output), ["Button (client)", "index", "parts (client)"]);
});

test("a component that client code only re-exports is rejected if it would lose the directive", async (t) => {
  const files = {
    "client.ts": `${CLIENT}export { Button } from "./button.js";`,
    "button.ts": "export const size = 1; export const Button = () => size;",
    "styles.ts": 'import { size } from "./button.js"; export const styles = size;',
  };
  const styles = 'export { styles } from "./styles.js";';
  const message =
    /client\.ts: "Button" would lose "use client", as server code also uses button\.ts: add the directive/;

  const rejected: Record<string, Files> = {
    "by an entry": { "index.ts": `${styles} export { Button } from "./client.js";` },
    "with export *": { "index.ts": `${styles} export * from "./client.js";` },
    "through a file without the directive": {
      "index.ts": `${styles} export { Button } from "./barrel.js";`,
      "barrel.ts": 'export * from "./client.js";',
    },
    "used in server code": {
      "index.ts": `${styles} import { Button } from "./client.js"; export const page = [Button];`,
    },
  };
  for (const [name, index] of Object.entries(rejected)) {
    await t.test(name, () => assert.throws(() => build({ ...files, ...index }), message));
  }

  await t.test("when another entry has the server code", () => {
    const entries = { index: "index.ts", styles: "styles.ts" };
    const index = { "index.ts": 'export { Button } from "./client.js";' };
    assert.throws(() => build({ ...files, ...index }, entries), message);
  });

  await t.test("but not if server code does not use its file", () => {
    const output = build({ ...files, "index.ts": 'export { Button } from "./client.js";' });
    assert.deepEqual(summarize(output), ["button (client)", "index"]);
  });

  await t.test("but not if its file has the directive", () => {
    const index = `${styles} export { Button } from "./client.js";`;
    const output = build({ ...files, "index.ts": index, "button.ts": CLIENT + files["button.ts"] });
    assert.deepEqual(summarize(output), ["button (client)", "index"]);
  });

  await t.test("but not if the entry has the directive", () => {
    const entries = { index: "index.ts", styles: "styles.ts" };
    const index = `${CLIENT}export { Button } from "./client.js";`;
    assert.deepEqual(summarize(build({ ...files, "index.ts": index }, entries)), [
      "button",
      "index (client)",
      "styles",
    ]);
  });

  await t.test("but not if server code only needs its type", () => {
    const index = `${styles} import { Button } from "./client.js"; export type B = typeof Button;`;
    assert.doesNotThrow(() => build({ ...files, "index.ts": index }));
  });
});

test("a package re-exported by client code is rejected, as the directive would be lost", async (t) => {
  const indexes = ['export { Carousel } from "./carousel.js";', 'export * from "./carousel.js";'];
  const rejected = ['export { Carousel } from "pkg";', 'import { Carousel } from "pkg"; export { Carousel };'];
  for (const source of rejected) {
    await t.test(source, () => {
      for (const index of indexes) {
        assert.throws(
          () => build({ "index.ts": index, "carousel.ts": CLIENT + source }),
          /carousel\.ts: "Carousel" from "pkg" would lose "use client"/,
          index,
        );
      }
    });
  }

  const accepted = {
    "but not if it is only a type": 'export type { Carousel } from "pkg";',
    "but not if client code wraps it": 'import { Carousel as Base } from "pkg"; export const Carousel = Base;',
  };
  for (const [name, source] of Object.entries(accepted)) {
    await t.test(name, () => {
      for (const index of indexes) {
        assert.doesNotThrow(() => build({ "index.ts": index, "carousel.ts": CLIENT + source }), index);
      }
    });
  }

  await t.test("but not if the entry has the directive", () => {
    assert.deepEqual(summarize(build({ "index.ts": `${CLIENT}export { a } from "pkg";` })), ["index (client)"]);
  });
});

test("client code that uses its own entry is rejected", () => {
  const files = {
    "index.ts": 'export { Button } from "./Button.js"; export const version = 1;',
    "Button.ts": `${CLIENT}import { version } from "./index.js"; export const Button = version;`,
  };
  assert.throws(() => build(files), {
    message: "chunks import each other:\n  Button -> index (Button.ts)\n  index -> Button (index.ts)",
  });
});

test('"use server" is rejected', () => {
  assert.throws(() => build({ "index.ts": '"use server"; export const a = 1;' }), /"use server" is not supported/);
});
