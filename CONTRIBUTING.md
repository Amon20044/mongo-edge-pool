# Contributing

Thank you for helping improve mongo-edge-pool. This guide explains how to set up the project, what
a good change looks like, and how to send it.

## Before you start

- For a bug, [open an issue](https://github.com/Amon20044/mongo-edge-pool/issues/new/choose) with
  the steps to reproduce it, unless the fix is small and obvious.
- For a new feature or a change to the public API, open an issue first and describe the problem it
  solves. The package stays small on purpose, so not every feature fits.
- Report security issues privately. Read [SECURITY.md](SECURITY.md).

## Set up

You need Node.js 20 or later.

```sh
git clone https://github.com/Amon20044/mongo-edge-pool.git
cd mongo-edge-pool
npm install
```

## Run the checks

```sh
npm test                  # unit tests, no network needed
npm run test:integration  # against a real MongoDB server, downloaded by mongodb-memory-server
npm run typecheck         # checks types/ against test/types/usage.ts
```

`npm run check` runs all three. CI runs them on Node.js 20, 22, and 24, and builds the example
Worker with `wrangler deploy --dry-run`.

To try the example Worker against your own cluster, follow
[examples/worker-mongodb](examples/worker-mongodb/README.md).

## Guidelines

- **No runtime dependencies.** The package works with any driver you pass in. Keep it that way.
- **Test every change.** A bug fix needs a test that fails without the fix. Use the fake timers and
  namespaces in `test/helpers.js` so tests run fast and without a network.
- **Keep the invariants.** Read [docs/architecture.md](docs/architecture.md). In particular, a
  refusal must happen before any work runs, and an idle object must leave no sockets or timers.
- **Update docs with the API.** A change to the public API updates its TSDoc, `test/types/usage.ts`,
  the README, the docs page, and `llms.txt`.
- **Write strict TypeScript.** The source in `src/` is TypeScript 7 with the strictest settings
  (`isolatedDeclarations`, `exactOptionalPropertyTypes`, `erasableSyntaxOnly`). `npm run build`
  compiles it to `dist/`: ES modules, type declarations and source maps. Every export gets TSDoc:
  what it does, its defaults, an example, and its time and memory cost.
- **Follow the existing style.** Two-space indentation, single quotes, semicolons. See
  `.editorconfig`.

## Send a pull request

1. Create a branch from `main`.
2. Make your change, with tests.
3. Run `npm run check`.
4. Add a line under **Unreleased** in [CHANGELOG.md](CHANGELOG.md) if users will notice the change.
5. Open a pull request and fill in the template.

A maintainer reviews pull requests as soon as possible. Small, focused pull requests are reviewed
faster.

## Release (maintainers)

1. Move the **Unreleased** entries in `CHANGELOG.md` under a new version heading.
2. Run `npm version <major|minor|patch>`. It updates `package.json` and creates a `v*` tag.
3. Push the commit and the tag: `git push --follow-tags`.

The release workflow runs the tests and publishes to npm with
[provenance](https://docs.npmjs.com/generating-provenance-statements). It needs an `NPM_TOKEN`
repository secret with publish access. Then it creates the GitHub release.

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). By taking part, you agree to
follow it.
