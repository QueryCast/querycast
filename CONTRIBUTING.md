# Contributing to QueryCast

We welcome bug reports, documentation improvements and changes to core. Please follow the
[code of conduct](CODE_OF_CONDUCT.md). Report security concerns [privately](SECURITY.md).

Search Issues first. For a large change, describe the problem and a concrete example before starting
implementation. Small fixes can go straight to a pull request.

## Work locally

Fork the repository, clone your fork and create a branch from main. Install Bun and Node.js 26, then run

```sh
bun install --frozen-lockfile
bun run dev
```

Choose **Try a sample report** in an empty library to work without credentials. For server features,
use the [development guide](docs/operations/00_development.md) and a disposable data directory.
The [architecture overview](docs/internals/01_architecture.md) explains how both apps fit together.
[AGENTS.md](AGENTS.md) lists project conventions and the internal guide for each area.

## Check your change

Run `bun run typecheck` and `bun run lint`, then the tests covering the behaviour you touched.
For example, a personal workspace change can be checked with `bun test ./server/hosted.test.ts`.
Use only a disposable database for `TEST_DATABASE_URL`. The test harness clears its tables.

For UI changes, walk through the affected flow in the app. Check narrow layouts, edit and view modes,
and both local and live sources where relevant. See [testing](docs/internals/07_testing.md) for focused
commands and when to keep a regression test.

## Open a pull request

Keep each PR focused on one problem. Start with a draft and mark it ready when you want review and CI.
Describe the result, how you verified it and anything you couldn't check. Include before and after screenshots
for visual changes. Use fictional data and upload images to GitHub. Explain why any new dependency is needed.
Update the [user guide](docs/README.md) if the steps people follow have changed.

You retain your copyright and submit core contributions under the [Apache License 2.0](LICENSE).
No separate CLA is required. Only contribute work you have permission to submit. Identify third-party
material and include the required notices. Only maintainers work on Enterprise code under `ee/`.
