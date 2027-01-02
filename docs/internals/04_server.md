# Server

`server/app.ts` builds the one Hono app from injected dependencies (`AppDeps`), so tests run it in-process over an
in-memory database. `server/start.ts` opens the database and blob store and listens; `server/cli.ts` is the CLI
(`querycast`, `querycast migrate`, `querycast backup <dir>`, `querycast restore <dir>`, `querycast job gc`). Settings come from flags or
`QUERYCAST_*` variables (`server/settings.ts`); missing or contradictory settings stop startup with a message naming them.

The hosted service runs the same CLI with `runCli(argv, { extensions })` from a private repo. Its hooks decide each
workspace's limits, whether view links show the "Made with" badge, can observe or refuse account deletion or print an
operator note after suspension, register extra tables for `migrate`/`backup`/`restore`, and add extra routes. The
factory receives `migrate` (`"latest"`, `"new-only"`, `"check"` or `false`) and `purpose` so local-only commands
(`migrate`, `backup`, `restore`, `user suspend`) need not require live service credentials, and `restore` refuses a
backup that predates the extension's tables instead of silently overwriting them. This server only enforces what
`limitsFor` returns (`server/limits.ts`), so with no extensions a server has no limits beyond `--max-snapshot-mb`.
A hook's answer is trusted as is: keep it fast, since uploads, report creation and sheet refreshes ask it each time.

Storage counts each distinct blob currently held by a workspace's saved reports, uploaded files, bound sheets or
pending uploads (`server/limits.ts`). A bound sheet with a snapshot has one live owner (`sheet_bindings.snapshot_hash`):
publishing a refresh drops any uploaded file copy and advisory report reference for that source, and unlinking moves
the current snapshot back onto the report, so replaced sheet data never counts twice or reappears over the limit. A
sheet refresh that doesn't fit stores nothing, keeps the last data and retries later like any temporary failure. Signed
uploads count from when the URL is given (`pending_uploads`), and server-side blob writes stage there before writing
to the blob store so a failed or interrupted write leaves no uncounted bytes.

JSON request bodies are capped at 2 MB, and sign-in bodies at 64 KB, before they are read: Bun accepts a body as large as
a data snapshot, which only file uploads and the signed blob upload need. The page's CSP lets scripts load only from the app's own origin
and Google sign-in and the Picker, so a feature that loads a script from anywhere else adds its origin there.

## Database

Kysely over SQLite (`bun:sqlite`, through our own dialect in `server/db/bunSqliteDialect.ts`) or Postgres (`pg`), chosen
from the database URL. One schema and one set of migrations (`server/db/migrations.ts`) serve both, so every query must be
portable:

- Ids are application-generated UUIDv7 text, shared with the client (`src/document/uuid.ts`).
- Timestamps are ISO strings, booleans are 0 or 1.
- Never query inside JSON columns. A report is one JSON column plus real columns for its metadata; what the server needs to
  look up is written to its own rows when the report is saved.
- SQLite runs with WAL, foreign keys on and a busy timeout.

Reports carry a `rev` for optimistic concurrency: a save names the revision it started from and fails on a mismatch. The
editor then [merges](11_ai-connections.md#one-merge) and saves again, and asks the person only about what both changed. Saved versions live in `report_versions`. Each write trims older versions to a
per-report count and JSON-size cap (always keeping the newest two so restoring can be undone, and preferring the last of
each day over a busy day's older versions). With a storage limit, files only versions hold are capped at that limit too. A restore is a save like any other:
it records the revision it replaces as a version first, saves the old content under the current name (renaming is the
owner's), and records itself, so restoring is undone by restoring again. Any save leaves the bindings of sources it
removes to gc's grace rather than deleting them, so undoing it or restoring back finds them still bound. They go at once
when someone new can edit the report, who could otherwise bring the source back and query it on its owner's account. The
editor reloads the restored report, which starts its undo history afresh; another tab with the report open merges it
like any other change.

## Blob store

Data snapshots and images live in a blob store (`server/blobs/blobStore.ts`): local disk by default, or an S3-compatible
bucket. The browser moves images and exported snapshots straight to and from it. A file someone adds is the exception:
it goes through the server, which has to read it.

- Keys are `<workspace id>/<sha256>`. Identical bytes are stored once per workspace, and a hash is never readable from
  another workspace.
- A caller asks for a signed URL and uploads or downloads with it. A signed URL grants one method on one key until it
  expires. An upload is refused unless it is exactly the signed size and its SHA-256 matches the key. Every implementation
  passes `blobStoreContract.ts`.
- On local disk, signed URLs point at a route on the server itself, so the client code is the same.
- A report reads only bytes it was given: by an upload, a sheet refresh, or as a copy or import of a report that has
  them, if the person can read them (`report_blobs`, written by `holdBlobs()`). Saving never gives it any. Edit-link editors write the report's JSON,
  and the owner's next autosave repeats it, so a hash there proves nothing.
- A blob stays alive while something references it: a `blob_refs` row (written whenever a report or version is saved, for the bytes it was given),
  a `report_files` row, or a sheet binding's snapshot hash (`server/blobs/refs.ts`).
- A report also reads what its [saved sources](03_data-sources.md#saved-sources) were given, for as long as it may use them
  (`readThrough()`).

## DuckDB

Files and sheets are read and queried by DuckDB inside the server (`server/duckdb/engine.ts`). It starts with the
server, before any request is answered, closes after a minute without queries or builds, and reopens on the next. One instance answers every report within `--query-memory-mb`,
with one thread per 256 MB up to the number of cores. Building a typed table takes a second, short-lived
one under the same limit, and reading an uploaded file a third under half of it, one of each at a time, so DuckDB can
briefly use two and a half times the setting.

- A finished result sits outside DuckDB's memory limit until it is read. So each statement fills a temporary table, which
  is inside it, and a result over 32 MB is refused before it reaches JavaScript.
- Workspaces take turns for builds and statements, and people for reading uploads, so one with a lot to do delays others
  by one job. Each workspace is capped to a share of statement connections and the waiting line, so one gets "busy"
  before filling the line for the rest. One person's unfinished uploads can take half the room for uploads, and one that stalls is dropped.
- `<data dir>/query-cache` holds each data snapshot in use and one DuckDB file per snapshot and set of field types.
  It is only a cache: emptied when the server starts, kept while an idle instance is closed, rebuilt from the
  blob store on demand, and trimmed to `--query-cache-mb`, least recently used first.
  A build's own files and spilled queries come on top, each within the same limit again. A typed table that takes two
  minutes to build is refused until the server restarts. Two servers can't share a data directory.
- Statements run on DuckDB's own threads, and the server only polls for the result. The client library's `run` waits on a
  thread Bun shares with file access and password hashing, so as many slow charts as there are cores would stall
  every request.
- Statements come only from the planner and `server/duckdb/`. The instance also has no access to the network, to extensions or to files
  outside the cache, as a second barrier.
- `scripts/compile-server.mjs` puts DuckDB's native library inside the compiled binary, which unpacks it into the cache
  folder at startup. `bun build --compile` alone makes a binary that can't read or query any file, so anything that compiles its own
  entry point uses the script too.

## Garbage collection

`querycast job gc` (`server/jobs/gc.ts`) thins versions older than 30 days to the newest of each day, deletes blobs
nothing references once they are more than 7 days old, drops orphaned bindings, saved sources nothing was ever added to,
and expired or collected pending uploads, and prunes expired live query cache rows. It is safe to run while the server
is up: each blob is claimed under its workspace's lock with a short-lived `deleting:` row in `pending_uploads` and
deleted from the blob store after the transaction commits, while registrations reserve bytes in `pending_uploads` before
checking the store, so blob-store I/O never holds a database transaction open and a registration never attaches bytes gc
is deleting. Startup only checks that
the bucket answers, so one that is unreachable stops startup with its own error. Once listening, and every hour after,
each server tries to claim the day's run in the database and one wins. A run that fails is not tried again until the
next day. The CLI ignores the schedule.

## Backup and restore

A backup is a SQLite file and the blobs in the local disk layout, whatever the server runs on, so one restore path
serves every pair of source and target. Rows move between dialects with `server/db/transfer.ts`, which copies table by
table in foreign key order: a migration that adds a table adds it there too. Restore upgrades a copy of the backup's
database, never the backup, and fills the target in one transaction, so a failure leaves it as it was. Blobs go in
before rows, so a restored row never names a file that isn't there.

Backup runs alongside a live server and its daily gc. It copies blobs first, then the database, then any blob the
database copy names that the first pass missed, and only then writes `querycast.db`. Gc deletes bytes only once
nothing names them, so a blob deleted before the first pass reached it is one the database copy no longer names. Copying
the database first instead could save rows naming a blob gc deleted before its bytes were copied, which restore refuses.
