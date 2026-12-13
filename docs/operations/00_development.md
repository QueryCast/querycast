# Development

## Requirements

- Bun, which installs packages and runs the server and its tests.
- Node 24, which runs Vite, Vitest and Playwright.
- Playwright's Chromium for e2e: `bunx playwright install --with-deps chromium`.

## Running

```bash
bun install --frozen-lockfile
bun run dev        # the static app on the Vite dev server (http://localhost:5173)
bun run build      # build dist/
bun run server --data-dir "$(mktemp -d)"  # serve dist/ at http://127.0.0.1:8080 with disposable data
```

The server keeps its data in `./querycast-data` unless `--data-dir` says otherwise. Run `bun server/main.ts --help` for
its options; the self-hosting guide documents them: [self-hosting.md](../user/self-hosting.md).

Private Google Sheets in the static dev app need `VITE_GOOGLE_CLIENT_ID` and `VITE_GOOGLE_API_KEY` in `.env.local` (see
`.env.example`). The server takes the same values at runtime instead.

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
`public/assets/duckdb-extensions/` holds the DuckDB extensions the app loads, synced by
`scripts/sync-duckdb-extensions.mjs`. Both outputs are committed so the app never fetches them from a third party at run
time; re-run the scripts only to change versions.
