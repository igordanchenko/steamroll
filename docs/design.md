# Design

Why steamroll works the way it does, for decisions that the code does not
explain. For what is not supported, see [Limitations](limitations.md).

## Principles

- Support what real libraries need, and add more when a library needs it.
- Defaults that work without settings. Options only select the input, the
  output, and the tsconfig. None of them change how the source is flattened.
- `tsc` is only used as a command, and the flattener does not know types. This
  keeps it independent of the library's TypeScript version.
- The command is the only public interface: `exports` has only `package.json`.
- Names of shared chunks are internal, and can change between releases.

## Chunks

**A folder with the name of an entry becomes `button/index`**, as in
`src/button.ts` next to `src/button/`. Splitting it into files would also avoid
the clash, but it would then be an error if those files import each other.

**Entries never export more than their source.** If another chunk needs more,
the error names what to export. Adding the export silently would make internal
names public.

**Shared chunks also export all types of their modules.** `tsc` may need them to
write inferred types, and fails with TS4023 without them. Entries, and chunks
that `declare module` blocks extend, do not get these exports, because users
would see them. TS4023 can still appear there. The exports are type-only even
for classes and enums: exporting the values would be simpler, but would add
unused exports to `.js`.

## Client and server code

**`"use client"` is never added automatically.** Client-only APIs (`useState`,
`createContext`) can be detected, but not where the boundary belongs. Marking
the files that use them would often mark hooks instead of components, and server
components would then call client references. Client-only code in packages
cannot be seen at all. A wrong boundary breaks users while the build passes:
props must be serializable, and server code cannot call the exports.

**Constants that a `"use client"` file only re-exports are errors in the same
cases as components**, because the two cannot be told apart.

## Extending types

**`declare module "./types.js"` keeps a relative path**, which points to the
chunk. Rewriting it to the package name is not needed with TypeScript 5.0+.

**Global declarations in `.d.ts` files are not included.** Including them was
tried. It pulled in original sources and files that `tsconfig.json` excludes,
and published types that users do not have.

## Code

**Code that runs on load is an error**, except for initializers and assignments
to `displayName`. Files are merged and re-exporting files are skipped, so the
order in which code runs cannot be kept.

**Paths with `import.meta.url` are not adjusted.** They can be computed, and a
file that such a path points to is only built if it is an entry. Rejecting them
would also block valid uses, such as `createRequire(import.meta.url)`.

**`emitDecoratorMetadata` is not reported**, because detecting it would need
`tsconfig.json` with everything that it extends.

**`/// <reference>` comments move to the top of the chunk**, as TypeScript
ignores them below code. This is safe because `tsc` applies them to the whole
program. They are not replaced with `import type {} from "pkg"`, which would
always stay in the declarations and load the types for users, too.

## Behavior of tsc

- Inside `declare module "pkg"`, exports that the package declares directly
  (`export interface Theme`) win over names in the file. Those in
  `export { type Theme }` do not. Chunks only use the second form.
- The package of a `declare module "pkg"` block is only found if some file also
  imports it.
- `declare module` also extends an interface that the named file re-exports from
  another file.
- Inferred types can be written differently than in a build of the original
  files, for example with a wider alias.

## Options

**`tsconfig.build.json` is only used with `-p`**, not when it exists. It may be
left over from another build, and its options would apply without notice.

**The folders are options of the command**, not `rootDir` and `outDir` from
`tsconfig.json`. Those are often set for other uses of `tsc`, and reading them
would need the file with everything that it extends.

**Watch mode only watches the sources**, not `package.json` or tsconfig files. A
tsconfig can extend files in other folders and packages, so watching all of them
would mean resolving `extends` like `tsc`, and watching some would be hard to
explain. Each build reads them again, so the next change to a source is enough.

## Known gaps

These are rare and left alone, in addition to those under "Not reported" in
[Limitations](limitations.md#not-reported):

- Client and server modules that use each other's chunks can form a cycle that
  the modules themselves do not have. This is an error.
- Interrupting a build, or watch mode through npm, can leave a `.steamroll-*`
  folder in `node_modules`. It is harmless. Handling the signal in normal builds
  was tried, but scripts must still stop on Ctrl+C, which is easy to break.
- Files without imports and exports, whose declarations are global, become
  ordinary modules.
- `export default x` still follows `x` if it is imported from a file that
  reassigns it.
- `export default Foo`, where `Foo` is both a type and a variable that is
  reassigned, only exports the value.
- In `.d.ts` files, TypeScript also exports declarations without `export`,
  unless the file has an `export {}`. Importing one is an error ("has no export
  named").
- The error `JSX needs "React"` also appears with `"jsx": "react-jsx"`, where
  the build would work, as steamroll does not read that setting. In a chunk with
  JSX, a `declare module "pkg"` block that uses React under another name may
  cause it, too (not tested).

## Rejected ideas

- **Caching parsed modules in watch mode:** would save about 100 ms per rebuild
  (estimate). Modules hold resolved paths that depend on which other files
  exist, so the cache would need invalidation. Most of a build is `tsc`.
- **Starting the `tsc` run for types before the copies without comments are
  written:** the gain was within noise.
