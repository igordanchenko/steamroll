# Contributing

Thank you for taking the time to contribute to `steamroll`.

## Code of Conduct

`steamroll` has adopted the
[Contributor Covenant](https://www.contributor-covenant.org/) as its Code of
Conduct, and we expect project participants to adhere to it. Please read
[the full text](CODE_OF_CONDUCT.md) so that you can understand what actions will
and will not be tolerated.

## Submitting an Issue

Open an issue at <https://github.com/igordanchenko/steamroll/issues>. If your
code is not supported yet, [Limitations](docs/limitations.md) may have a
workaround. You are still welcome to request support for it, see
[Feature requests](#feature-requests).

For a bug, please include:

- The versions of steamroll, TypeScript, and Node.
- A minimal repro: the source files, the `exports` from `package.json`, and the
  `compilerOptions` from `tsconfig.json`.
- The observed and expected output, with any error verbatim.

For security issues, **do not open a public issue**. See
[`SECURITY.md`](SECURITY.md).

### Feature requests

New features and patterns are welcome when a real library needs them. Please
tell us which library you maintain or contribute to, and what keeps it from
using steamroll. A link is best. If the code is not public, a reduced example
works, too.

We weigh each request against its complexity, the available workarounds, and the
[design](docs/design.md), so a good case is not a guarantee. We don't add
support for patterns that were only found by reviewing the code. Bugs are
different: if the build succeeds but the output is wrong, please report it
however you found it, unless it is listed under
[Not reported](docs/limitations.md#not-reported).

## Sending a Pull Request

1. For non-trivial changes, open an issue first to align on the approach.
2. Fork the repository and create a topic branch from `main`.
3. Add tests for any behavior changes.
4. Run `npm run ci` locally. It must pass before you submit.
5. Open a PR, link the issue if applicable, and describe what changed and why.

Before you add support for a new pattern, please open a
[feature request](#feature-requests). [Design](docs/design.md) explains the
reasons behind decisions, and is worth reading before larger changes.

### Setup

Requires Node 24+ and npm 11.

```sh
git clone https://github.com/igordanchenko/steamroll.git
cd steamroll
npm install
```

Node runs the TypeScript source directly, so you can try a change on a library
without a build:

```sh
node src/cli.ts path/to/library
```

### Scripts

| Script              | Purpose                         |
| ------------------- | ------------------------------- |
| `npm test`          | Run the tests (`node --test`)   |
| `npm run typecheck` | Check types with `tsc`          |
| `npm run lint`      | Lint with oxlint                |
| `npm run format`    | Format with oxfmt               |
| `npm run build`     | Compile `src` to `dist`         |
| `npm run ci`        | Typecheck + lint + build + test |

To run a single test file or match by name:

```sh
node --test test/chunks.test.ts
node --test --test-name-pattern="declare module" test/flatten.test.ts
```

### Tests

Most tests only flatten the source and check the resulting text. Tests of the
real build, the CLI, and watch mode create a library in a temporary folder with
`createLibrary` from `test/utils.ts`, and run its `tsc`.

CI also runs the latter with TypeScript 6. To do the same locally:

```sh
npm install --no-save typescript6@npm:typescript@6
TEST_TYPESCRIPT=typescript6 node --test test/build.test.ts test/cli.test.ts test/watch.test.ts
```

### Commit messages

Commits must follow
[Conventional Commits](https://www.conventionalcommits.org/), without scopes.
`commitlint` checks them on commit and on push via Husky.

Prefer narrow, focused commits. semantic-release derives the version bump and
release notes from each commit's message.

Common types: `feat`, `fix`, `perf`, `docs`, `test`, `refactor`, `chore`, `ci`,
`build`.

### Code style

- oxlint and oxfmt run on staged files via `lint-staged`, so you normally don't
  need to run them manually.
- If a hook fails, fix the reported issue and re-stage rather than bypassing it
  with `--no-verify`.

### Releases

Releases are automated by
[semantic-release](https://github.com/semantic-release/semantic-release) on
pushes to `main`, and prereleases on pushes to `next`. You do not need to bump
the version or edit `CHANGELOG.md`.

## License

By contributing code to this repository, you agree to license your contributions
under the project's [MIT License](LICENSE).
