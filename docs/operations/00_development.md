# Development

## Requirements

- Bun, which installs packages and runs the server and its tests.
- Node 26, which runs Vite, Vitest and Playwright.
- Playwright's Chromium for e2e: `bunx playwright install --with-deps chromium`.

## Running

```bash
bun install --frozen-lockfile
bun run server --data-dir "$(mktemp -d)"  # the API, at http://127.0.0.1:8080, with disposable data
bun run dev                               # in another terminal: the app on the Vite dev server, http://localhost:5173
```

The dev server passes `/api` and `/blobs` on to the server at port 8080; set `QUERYCAST_DEV_SERVER` for another address.
To run what a release runs, `bun run build` first, then start the server and open it: it looks for `dist/` when it starts.

The server keeps its data in `./querycast-data` unless `--data-dir` says otherwise. Run `bun server/main.ts --help` for
its options; the self-hosting guide documents them: [self-hosting.md](../user/self-hosting.md).

## Checks

```bash
bun run typecheck
bun run lint           # oxlint, with the rules in lint/
bun run test           # client unit tests (Vitest); plain `bun test` is Bun's own runner
bun run test:server    # server tests (Bun)
bun run e2e            # Playwright
```

See [07_testing.md](../internals/07_testing.md) for Postgres, S3 and e2e options.

## Bundled data

`public/assets/maps/` and `src/geo/countries.generated.ts` are built from Natural Earth by `scripts/sync-map-data.mjs`.
The output is committed so the app never fetches it from a third party at run time; re-run the script only to change
versions.
