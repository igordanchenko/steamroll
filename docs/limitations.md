# Limitations

What steamroll does not support today. Most of these are errors that name the
file. For the reasons behind some of them, see [Design](design.md).

This list can change. If one of these keeps your library from using steamroll,
please open a
[feature request](https://github.com/igordanchenko/steamroll/issues/new?template=feature_request.yml).

## Unsupported, with a workaround

- **CSS imports**, also from packages (`import "./style.css"`): give the
  stylesheet its own line in `exports`, such as
  `"./styles.css": "./dist/styles.css"`, and let users import it. Another tool
  has to write the file.
- **Code that runs on load** (`import "./setup.js"`, `register();`): export a
  function that users call, or call it where the result is needed.
- **`import * as icons from "./icons.js"`** and `export * as`: use named
  imports. If you need an object, write it out:
  `export const icons = { Close, Next }`. Namespaces of packages work.
- **`export * from "package"`**: list the names.
- **Names that one entry takes from the code of another**, if that entry does
  not export them: export them there.
- **Inferred types that need a type from an entry**, if that entry does not
  export it (error TS4023, "cannot be named"): export the type there.
- **`"use client"` files that only re-export a component**, if it is from a
  package or from an own file that server code uses, too: for a package, assign
  the component to a new constant. For an own file, add the directive there.
- **Path aliases** (`import "@/utils.js"`): use relative paths.
- **Wildcards in `exports`** (`./dist/icons/*`): list each entry. Wildcards for
  other files, such as `./dist/*.css`, are fine.
- **Command-line scripts**: keep a small script outside `src`, such as
  `bin/cli.js`, that imports an entry from `dist`.
- **CommonJS output**: `require()` can load the output in Node 20.19+ and
  22.12+.
- **Import attributes** (`with { type: "json" }`): move the data to a `.ts` file
  with `export default { … } as const`.
- **`import.meta.env`**, which exists only in Vite: use `process.env.NODE_ENV`,
  or `import.meta.env?.DEV`.
- **Namespaces** (`namespace Icons { … }`): use separate exports.
- **`import("./types.js").Props` types** from own files: use `import type`.
- **Type assertions such as `<Props>value`** in a chunk with JSX: use
  `value as Props`.
- **`"use server"`, `"use cache"` and others** at the top of a file: move the
  directive into the functions.
- **Global types in `.d.ts` files** in `src`: use `declare global { … }` in a
  `.ts` file that the library imports something from.
- **`declare const DEV: boolean` in several files** of one chunk: export it from
  one of them, and import it in the others.
- **`declare const DEV: boolean` imported from another chunk**, such as from a
  file that several entries use: declare it once in each chunk.
- **`// @ts-nocheck`**: use `// @ts-expect-error` where it is needed.
- **`// @ts-expect-error` above an import**, which is dropped: for a package
  without types, point `paths` in `tsconfig.json` to a local `.d.ts` file.
- **`// @ts-expect-error` for an unused variable**: remove the variable, as
  `noUnusedLocals` is turned off in the build.
- **`import React` in one file and `import * as React` in another** of the same
  chunk, if it has JSX: use the same style everywhere.
- **`@jsxImportSource` comments**: set `jsxImportSource` in `tsconfig.json`.
- **`"jsx": "preserve"` and `"react-native"`**: use `"react-jsx"`.
- **Paths in `types`** in `tsconfig.json`, such as `["./types/globals.d.ts"]`:
  use the name, `["globals"]`, and set `typeRoots` to
  `["./types", "./node_modules", "./node_modules/@types"]`. `tsc` then looks for
  every name in `types` only in these folders, so in a monorepo, add those of
  the root if packages are installed there, such as
  `"../../node_modules/@types"`.
- **`${configDir}`** in `paths` or `typeRoots`: use paths that start with `./`.
- **A solution-style `tsconfig.json`** with `references` but no files of its
  own, such as
  `{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }`: compiler
  options are not read from the configs that it references. Pass the one for the
  library with `-p`, such as `steamroll -p tsconfig.app.json`.

## Unsupported, no workaround

- Source maps
- Dynamic `import()` and `import defer`
- JavaScript sources, even with a `.d.ts` file next to them
- Imports that would make chunks import each other, such as a client component
  that imports from its own entry
- Exporting a name that a file both imports and declares, such as an imported
  type `Config` next to `const Config`
- `/// <reference>` with a path, or with `types` or `lib` but no
  `preserve="true"`

## Not reported

The build succeeds without a warning in these cases, so keep them in mind:

- Initializers with side effects, such as `const app = setup()`, can run in
  another order than in the source, or not at all if other files only use names
  that their file re-exports.
- Relative paths with `import.meta.url` are not adjusted. They must be correct
  from the output file, not from the source file.
- `stripInternal` is turned off, so names marked `@internal` stay in `.d.ts`.
- `import.meta.env` is not found behind a cast or in a destructured
  `import.meta`.
- A custom `jsxFactory` is not taken into account.
- Renamed classes and functions keep the suffix in `name`, which shows in
  `error.name`, stack traces and React DevTools. Classes and functions that
  entries export keep their names, unless they collide with a global or with
  each other. Set `displayName` on components where the name matters.
- `emitDecoratorMetadata` is not supported. It can record classes as `Function`,
  or use them before they are defined, which fails when the file is imported.
- Client-only APIs, such as `useState`, are not reported in files without
  `"use client"`.
- A path alias with the name of an installed package is taken for the package.
- Imports from packages are not adjusted. With `"moduleResolution": "Bundler"`,
  some compile but fail in Node, such as `lodash/debounce` without `.js`.
- A file that is only imported for its types is still printed with its code, so
  users load the packages that the code imports.
- An interface that a `declare module` block extends becomes a public type of
  the entry whose chunk declares it, even if the entry does not export it.
- Files outside the source folder can be imported, but watch mode does not
  rebuild when they change. Point `--src` at a folder that contains them all.
- Files that the library imports from the output folder, such as a hand-written
  `.d.ts` file, can be overwritten by the build. Keep them in the source folder.
