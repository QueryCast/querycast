# Architecture

## Two apps, one codebase

- **Static app.** The Vite build in `dist/`, with no server. Reports and files live in the browser's IndexedDB. Local
  sources only.
- **Server.** One Hono app (`server/app.ts`) that serves the API and, when built, the same `dist/`. It adds a report
  library, data snapshots, sign-in, share links, server-side Google refresh and live sources, and answers view links'
  queries.

Report and file storage crosses one seam: `src/persistence/repositories.ts` defines the report and file repositories,
with an IndexedDB implementation and an HTTP one, and both must pass the same contract suite (`repositoryContract.ts`).
Beyond that seam, the app asks `serverConfig()` only to show or hide what needs a server (sign-in, share links, Google
refresh), never to run a different code path for the same feature.

## One server for hosted and self-hosted

Self-host is the server compiled with Bun into one executable per platform, with `dist/` and DuckDB embedded
(`scripts/build-release.sh`). Hosted runs the same app in a container. Settings decide the difference: database (SQLite
file or Postgres), blob store (local disk or an S3-compatible bucket) and auth (`none` or `accounts`).

Rules that keep it one server:

- No host-specific code or environment variables. Settings are `QUERYCAST_*` (`server/settings.ts`), with `PORT` and
  `DATABASE_URL` accepted as fallbacks; `GET /healthz` is the health check.
- No state on the host: the database and the blob store hold everything, so several instances can run behind a load
  balancer. The query cache in the data directory can be deleted at any time the server is stopped. Set `QUERYCAST_AUTH_SECRET` when running several: without it, each instance generates its own session
  secret in its data directory.
- Scheduled work is a subcommand that runs and exits (`querycast job gc`), so any scheduler can run it.
- Long work (live source queries) runs as a job the browser checks on, never as a long HTTP request.
- The server migrates its database on startup, so an upgrade needs no separate step. On Postgres the migrations run
  in one transaction behind a transaction-scoped lock, so instances that start together wait for each other, even
  through a transaction-mode pooler. `querycast migrate` does the same for deploys that want an explicit step. Other
  subcommands set up a new database but never upgrade one (`restore` replaces one, and only an empty one unless told
  to), so a newer build run by hand can't change a database older
  servers still use. There are
  no down migrations: an older build refuses a newer database, so rolling back past a migration means restoring a
  backup.

Sign-in is Better Auth, configured by settings; QueryCast owns what happens after it. See
[05_auth-and-sharing.md](05_auth-and-sharing.md).

## Client stores, never merged

Each kind of state has one Zustand store. The four that matter most:

- `src/document/store.ts`: the `Report`, with undo and redo. Only serialisable data; every change is one undo step.
- `src/ui/store.ts`: selection, panels and mode, plus runtime interaction state: active filters, drill paths, parameter
  values. Not saved.
- `src/data/status.ts`: each source's loading state and data version.
- `src/query/store.ts`: local query results keyed by a hash of the SQL. Not saved. Live query results have their own
  cache in `src/data/liveQuery.ts`.

Smaller stores hold one feature's server state (bindings, the viewport breakpoint). Don't fold one store into another,
and read them with narrow selectors.

## React Compiler

The client has no hand-written `useMemo`, `useCallback` or `memo`: React Compiler caches every value, callback and
JSX element a component builds, keyed on what it reads. It assumes render is pure, which leaves traps that compile
cleanly but misbehave:

- Anything read from outside React during render is cached as if it only changed with props, state or hook results:
  the clock, `window` and the DOM, a store's `getState()`, module state. Subscribe (a store selector,
  `useSyncExternalStore`), or read it through a hook that opts out with `"use no memo"`, as
  [`useUntracked.ts`](../../src/hooks/useUntracked.ts) does.
- The compiler decides which values share a cache entry, and a value created before a hook call and used after one is
  not cached at all. When expensive work (pivoting, text measurement, cell renderers) would rerun on a hover or a
  selection change, move it into a hook of its own: its arguments become its cache key.
- A child element shares a cache entry with the JSX around it, so a wrapper prop that flips often (a loading class)
  re-renders the child. Build expensive children such as chart renderers as their own variable.

The compiler runs through `oxc-transform-react`, the Rust port, not the Babel plugin, which made the first dev page
load over ten times slower. `panicThreshold: "all_errors"` in `vite.config.ts` fails the build on any component the
compiler can't compile. A hook over a library that changes objects in place, such as `@tanstack/react-virtual`, opts
out with `"use no memo"`.

## The `Report` type is the contract

`src/document/types.ts` is shared by every client layer and the server, which stores a report without querying inside
it ([04_server.md](04_server.md)). Reports can also be exported as a file, with or without their data.

How queries are planned and where they run: [03_data-sources.md](03_data-sources.md).
