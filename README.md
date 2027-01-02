<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg" />
    <img alt="steamroll" src=".github/assets/logo-light.svg" width="420" />
  </picture>
</h1>

[![Package](https://img.shields.io/npm/v/steamroll.svg?color=blue)](https://www.npmjs.com/package/steamroll)
[![Node](https://img.shields.io/node/v/steamroll.svg?color=blue)](https://www.npmjs.com/package/steamroll)
[![CI](https://img.shields.io/github/actions/workflow/status/igordanchenko/steamroll/release.yml?branch=main&label=CI&color=blue)](https://github.com/igordanchenko/steamroll/actions/workflows/release.yml)
[![License](https://img.shields.io/npm/l/steamroll.svg?color=blue)](https://github.com/igordanchenko/steamroll/blob/main/LICENSE)

A build tool for TypeScript libraries. It flattens the source into a few chunks,
then compiles them to `.js` and `.d.ts` with the library's own `tsc`.

</div>

## Why

Libraries with several entries, `"use client"` components, or types that users
can extend are hard to publish well:

- **Plain `tsc`** gets the code and types right, but writes one file per module.
  Every internal file ends up in the package.
- **Bundlers** write fewer files, but they can drop `"use client"` from shared
  chunks, or mix client and server code in one. Some also break `declare module`
  blocks that point to the library's own files.
- **Bundlers in unbundle mode**, which keeps modules separate, can preserve
  `"use client"`, but write one file per module again, like `tsc`.

steamroll writes a few readable chunks and keeps all of this working. The
JavaScript and the types come from the same chunks and the same compiler.

It is small on purpose and made for libraries of components and functions. If
one file per module is fine, `tsc` alone is enough. If you need source maps,
CommonJS output, or CSS imports, use a bundler.

## Usage

Requires Node 24+, and TypeScript 6 or 7.1.2+ in the library.

```sh
npm install -D steamroll
```

List the entries in `package.json` and run `steamroll`:

```json
{
  "type": "module",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    },
    "./button": {
      "types": "./dist/button.d.ts",
      "default": "./dist/button.js"
    }
  },
  "scripts": {
    "build": "steamroll",
    "start": "steamroll --watch"
  }
}
```

`"type": "module"`, `exports`, and a `tsconfig.json` file are required. No other
configuration is needed:

- **Entries** come from `exports`: `./dist/button.js` is built from
  `src/button.ts` or `src/button.tsx`.
- **Compiler options** come from `tsconfig.json`.

To change the defaults, use these options. The paths are relative to the library
root, which is the current folder unless you pass another one, as in
`steamroll path/to/library`.

| Option                 | Default         | Description                    |
| ---------------------- | --------------- | ------------------------------ |
| `--src <folder>`       | `src`           | Folder with the sources        |
| `--dist <folder>`      | `dist`          | Folder for the output          |
| `-p, --project <file>` | `tsconfig.json` | File with the compiler options |
| `-w, --watch`          |                 | Rebuild when sources change    |
| `-h, --help`           |                 | Show the usage                 |
| `-v, --version`        |                 | Show the version               |

For example, `steamroll -p tsconfig.build.json` uses the options for your build.
steamroll reads only `compilerOptions`, including those inherited through
`extends`. It picks the files itself, and overrides options such as `outDir` and
`declaration`.

If `typescript` is an alias of `@typescript/typescript6`, the build uses
TypeScript 6.

Watch mode only watches the source folder. Changes to `package.json` or a
tsconfig file apply on the next rebuild.

## Output

For example, a library with the entries `index`, `button`, and `dialog`:

```text
src/                      dist/
├── index.ts              ├── index.js
├── button.tsx            ├── button.js
├── dialog.tsx            ├── dialog.js
├── dialog/               └── utils.js
│   ├── Backdrop.tsx
│   └── useDialog.ts
└── utils/
    ├── classNames.ts
    └── isString.ts
```

Each `.js` file has a `.d.ts` file next to it. The files in `dialog/` become
part of the `dialog` entry, and `utils.js` is a chunk that both components
share.

- Entries export only what their source does, plus any types that
  `declare module` blocks extend.
- A library with a single entry that doesn't mix client and server code becomes
  one `.js` and one `.d.ts` file.
- Code that several entries use goes into shared chunks, named after their
  source folder or file.
- Relative imports always have the `.js` extension that `NodeNext` requires,
  even if the source leaves it out.
- `"use client"` directives are kept. Client and server code never share a
  chunk.
- Comments are kept in `.d.ts` and removed from `.js`, except for licenses
  (`/*! */`) and annotations such as `/* @__PURE__ */`.
- If the library has `declare module` blocks for its own files, its users need
  TypeScript 5.0+.
- `dist` is not cleaned before a build, and stays as it was if the build fails.

## Errors

steamroll reports unsupported code with the name of your file. Errors from `tsc`
have positions in the flattened code instead, even if the path looks like one of
yours.

To find them in your files, check those with `npx tsc --noEmit --declaration`,
and a tsconfig file that includes them. An error that does not show up there can
come from flattening. [Limitations](docs/limitations.md) has workarounds for
some of these.

## Limitations

The main things that are not supported:

- Dynamic `import()`
- Side effects on load, including CSS imports
- `import * as` and `export * as` of the library's own files
- Path aliases, and wildcards in `exports`
- CommonJS output, source maps, and JavaScript sources

Most unsupported code fails the build with an error that names the file. See
[Limitations](docs/limitations.md) for the full list with workarounds, and for
what steamroll does not report.

If one of these keeps your library from using steamroll, please open a
[feature request](https://github.com/igordanchenko/steamroll/issues/new?template=feature_request.yml)
and tell us about the library.

## License

MIT © 2026 [Igor Danchenko](https://github.com/igordanchenko)
