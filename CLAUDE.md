# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with
code in this repository.

## Project

steamroll is a build tool for TypeScript libraries. It flattens the source into
a few chunks of TypeScript, then lets the library's own `tsc` emit `.js` and
`.d.ts` from them.

- `README.md` covers usage.
- `docs/limitations.md` lists what is not supported, with workarounds.
- `docs/design.md` explains the reasons behind decisions, and lists rejected
  ideas and known gaps. Read it before design work, and update it when a
  decision changes.

## Commands

- **Check everything:** `npm run ci` (typecheck, lint, build, test)
- **Test:** `npm test`
- **Single test file:** `node --test test/chunks.test.ts`
- **Single test:**
  `node --test --test-name-pattern="declare module" test/flatten.test.ts`
- **Test with TypeScript 6:**
  `npm install --no-save typescript6@npm:typescript@6`, then
  `TEST_TYPESCRIPT=typescript6 node --test test/build.test.ts test/cli.test.ts test/watch.test.ts`.
  Only these files run the library's `tsc`. Do not replace `typescript` itself:
  `test/utils.ts` needs the TypeScript 7.1 API.
- **Typecheck, lint, format:** `npm run typecheck`, `npm run lint`,
  `npm run format`. The pre-commit hook lints and formats staged files.
- **Run from source:**
  `node src/cli.ts [library root] [-p file] [--src folder] [--dist folder] [-w]`
- **Package:** `npm run build`, then `npm pack`. There is deliberately no
  `prepack` script: npm skips it when `ignore-scripts` is set, and the archive
  would then contain no code.
- **Release:** semantic-release publishes from CI on pushes to `main` and
  `next`. The version in `package.json` is a placeholder.

## Architecture

`cli.ts` calls `build.ts`, directly or through `watch.ts`, which repeats the
build on changes. `build.ts` gets the entries from `entries.ts` and passes them
to `flatten.ts`, which loads files through `modules.ts`.

- `entries.ts` maps `exports` in `package.json` to source files.
- `modules.ts` parses one file with `oxc-parser` and resolves its scopes with
  `@typescript-eslint/scope-manager`. The flattener does not use the TypeScript
  API, so it knows nothing about types beyond their syntax.
- `flatten.ts` works on the whole module graph and returns the source text of
  each output file.
- `build.ts` writes that text to a temporary folder in the library's
  `node_modules`, so that packages resolve as usual, and runs `tsc` twice in
  parallel: with comments for declarations, and without them for JavaScript. It
  strips the comments itself, because `removeComments` would also remove
  `@__PURE__`.

Steps in `flatten.ts`:

1. Group modules by the entries that reach them, and by whether server code,
   client code, or both use them. Only run-time imports count, except for
   modules without code of their own.
2. Split groups into chunks, and name each after an entry in the group, else the
   highest folder that belongs entirely to the group, else the file. If the
   files and subfolders of such a folder do not import each other, each gets its
   own chunk. A folder with the name of an entry becomes `<folder>/index`.
3. Resolve every reference to a `Binding`: the original declaration or an
   external package.
4. Claim names per chunk; collisions get a suffix (`name$1`).
5. Print the original text with edits applied by position. There is no code
   generator.

## Invariants

- Unsupported code is an error that names the file, not silently wrong output.
  Exceptions are listed under "Not reported" in `docs/limitations.md`.
- An entry exports only what its source does, plus types that `declare module`
  blocks add or extend. It is an error if another chunk needs more from it.
- Code that runs on load is an error, except for initializers and assignments to
  `displayName`, because its order cannot be kept.
- Client and server code never share a chunk, and only client chunks get
  `"use client"`.
- Chunks must not import each other at run time. Cycles made only of types are
  fine.
- An entry that has `export *` from a module extended by `declare module` also
  gets `export type *` from its chunk. Otherwise the added types could not be
  imported from the entry. It is an error if that would also pass on names that
  the entry does not export.

## Scope

Support a new pattern when a real library needs it, not because a code review
found it, and ask before adding it. Until then, add a short error if it is easy
to detect, or a line under "Not reported" in `docs/limitations.md` if it is not.
Wrong output from supported code is a bug, however it was found.

## Conventions

- Node runs the source directly by stripping types: import with `.ts`
  extensions, and do not use enums, namespaces, or parameter properties.
- `build` in `test/utils.ts` only flattens. To test the real `build` from
  `src/build.ts`, create a library with `createLibrary`.
- In a test file, put the tests of the main contract first, roughly by
  importance, and edge cases last.
- When a test covers several cases of one rule or feature, give each a subtest
  with `t.test`, so that a failure names its case. A plain loop is fine for a
  single assertion that already identifies the input. Keep unrelated behavior in
  separate top-level tests.
- Use Conventional Commits without scopes. Hooks run commitlint on commit and on
  push.

## Checking a build in a library

- With Vitest, delete `node_modules/.vitest-cache` before each run. Otherwise,
  it can reuse modules from `src`, even with a separate `cacheDir`. Check that
  the tests really load the build.
- Tests that import both the build and internals from `src` get two copies of
  shared state, and can fail for that reason alone.
- Check the types of every `.d.ts` file. A check that starts from an entry
  misses files that the entry does not reach.
