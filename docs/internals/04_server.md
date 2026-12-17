# Server

`server/app.ts` builds the one Hono app from injected dependencies (`AppDeps`), so tests run it in-process over an
in-memory database. `server/start.ts` opens the database and blob store and listens; `server/cli.ts` is the CLI
(`querycast`, `querycast migrate`, `querycast backup <dir>`, `querycast restore <dir>`, `querycast job gc`). Settings come from flags or
`QUERYCAST_*` variables (`server/settings.ts`); missing or contradictory settings stop startup with a message naming them.

The hosted service runs the same CLI with `runCli(argv, { extensions })` from a private repo. Its hooks decide each
workspace's limits, whether view links show the "Made with" badge, and add billing routes. This server only enforces
what `limitsFor` returns (`server/limits.ts`), so with no extensions a server has no limits beyond `--max-snapshot-mb`.
A hook's answer is trusted as is: keep it fast, since uploads, report creation and sheet refreshes ask it each time.

Storage counts each stored file once, whether saved reports, uploaded files or bound sheets use it. A sheet refresh that
doesn't fit stores nothing, keeps the last data and is retried like any temporary failure, so it recovers once someone
makes room. A refresh leaves the report's saved JSON naming the snapshot it was last saved with. That one stays stored until
the report is saved again, but doesn't count while the binding holds newer data (`blob_refs.superseded_by`), like an old
version's. An upload through a signed URL counts from when the URL is given (`pending_uploads`) until a report registers
it or gc collects it, so on a server with limits gc has to run regularly.

JSON request bodies are capped at 10 MB, and sign-in bodies at 64 KB, before they are read: Bun accepts a body as large as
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

Reports carry a `rev` for optimistic concurrency: a save names the revision it started from and fails on a mismatch, which
the editor resolves in a conflict dialog. Saved versions live in `report_versions`. A restore is a save like any other:
it records the revision it replaces as a version first, saves the old content under the current name (renaming is the
owner's), and records itself, so restoring is undone by restoring again. Unlike an edit, it leaves the bindings of
sources it removes to gc's grace rather than deleting them, so restoring back finds them still bound. The editor
reloads the restored report, which starts its undo history afresh; another tab editing the report meets the usual
conflict dialog on its next save.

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
  them (`report_blobs`, written by `holdBlobs()`). Saving never gives it any. Edit-link editors write the report's JSON,
  and the owner's next autosave repeats it, so a hash there proves nothing.
- A blob stays alive while something references it: a `blob_refs` row (written whenever a report or version is saved, for the bytes it was given),
  a `report_files` row, or a sheet binding's snapshot hash (`server/blobs/refs.ts`).

## DuckDB

Files and sheets are read and queried by DuckDB inside the server (`server/duckdb/engine.ts`). It starts on the first such
request. One instance answers every report within `--query-memory-mb`. Building a typed table takes a second, short-lived
one under the same limit, and reading an uploaded file a third under half of it, one of each at a time, so DuckDB can
briefly use two and a half times the setting.

- `<data dir>/query-cache` holds each data snapshot in use and one DuckDB file per snapshot and set of field types. It is only a cache: emptied when
  the engine starts, rebuilt from the blob store on demand, and trimmed to `--query-cache-mb`, least recently used first.
  A build's own files and spilled queries come on top, each within the same limit again. A data snapshot that takes two
  minutes to build is refused until the server restarts. Two servers can't share a data directory.
- Statements run on DuckDB's own threads, and the server only polls for the result. The client library's `run` waits on a
  thread Bun shares with file access and password hashing, so as many slow charts as there are cores would stall
  every request.
- Statements come only from the planner and `server/duckdb/`. The instance also has no access to the network, to extensions or to files
  outside the cache, as a second barrier.
- `scripts/compile-server.mjs` puts DuckDB's native library inside the compiled binary, which unpacks it into the cache
  folder on first use. `bun build --compile` alone makes a binary that can't read or query any file, so anything that compiles its own
  entry point uses the script too.

## Garbage collection

`querycast job gc` (`server/jobs/gc.ts`) thins versions older than 30 days to the newest of each day, deletes blobs
nothing references once they are more than 7 days old, drops
orphaned bindings and uploads that never arrived, and prunes expired live query cache rows. Startup runs it once before listening, so an unreachable
bucket stops startup with the bucket's own error. It is safe to run while the server is up.

## Backup and restore

A backup is a SQLite file and the blobs in the local disk layout, whatever the server runs on, so one restore path
serves every pair of source and target. Rows move between dialects with `server/db/transfer.ts`, which copies table by
table in foreign key order: a migration that adds a table adds it there too. Restore upgrades a copy of the backup's
database, never the backup, and fills the target in one transaction, so a failure leaves it as it was. Blobs go in
before rows, for the same reason backup copies rows first.
