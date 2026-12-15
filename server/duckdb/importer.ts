/**
 * Turns a file someone uploaded into a data snapshot. The file is untrusted: it is read under limits on size, disk, time
 * and how many run at once, by a DuckDB that reaches only that file's own folder.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { WorkbookError } from "../../src/data/xlsx";
import { fileFormatOf, noteLines } from "../../src/data/fileFormats";
import type { Field } from "../../src/document/types";
import { SnapshotQueryError, type SnapshotEngine } from "./engine";
import { detectFields } from "./profile";
import { convertWorkbook } from "./workbook";

/** Worded for the person who added the file. */
export class ImportError extends Error {
  constructor(
    readonly wording: string,
    readonly status: 400 | 413 | 429 = 400,
  ) {
    super(wording);
    this.name = "ImportError";
  }
}

export type Importer = ReturnType<typeof createImporter>;
export type Received = { folder: string; path: string; size: number; release(): Promise<void> };
export type Parquet = { path: string; size: number; sha256: string };
type Source = { name: string; type: string; sheet?: string | undefined };

const MB = 1024 * 1024;

/** DuckDB's message goes on with the file's path and its dialect, which mean nothing to the person who added it. */
function readingProblem(error: unknown, name: string): ImportError {
  if (error instanceof WorkbookError || error instanceof ImportError) return error instanceof ImportError ? error : new ImportError(error.message);
  if (error instanceof SnapshotQueryError) return new ImportError("This file holds too much data for this server to read.", 413);
  const text = error instanceof Error ? error.message : "";
  if (/not utf-8 encoded/.test(text)) return new ImportError("This file is not saved as UTF-8 text. Save it as CSV UTF-8, then add it again.");
  if (/Out of Memory|max_temp_directory_size/i.test(text)) return new ImportError("This file holds too much data for this server to read.", 413);
  const first = text.split("\n")[0]!.replace(/^[A-Z][\w ]* Error: /, "").replace(/(["'])\/[^"']*\1/g, `"${name}"`);
  return new ImportError(first ? `This file could not be read: ${first}` : "This file could not be read.");
}

export function createImporter(engine: SnapshotEngine) {
  let held = 0;
  let turn: Promise<unknown> = Promise.resolve();

  return {
    /**
     * Stores the body as a file. The caller must `release` it. `maxBytes` counts the bytes after unpacking, and
     * `maxHeld` those of every file here at once.
     */
    async receive(
      body: ReadableStream<Uint8Array> | null,
      { gzip, maxBytes, maxHeld = maxBytes * 2, signal }: { gzip: boolean; maxBytes: number; maxHeld?: number; signal: AbortSignal },
    ): Promise<Received> {
      const folder = await engine.scratch();
      const path = join(folder, "file");
      let size = 0;
      const release = async () => {
        held -= size;
        size = 0;
        await rm(folder, { recursive: true, force: true });
      };
      const counted = new Transform({
        transform(chunk: Uint8Array, _encoding, next) {
          size += chunk.byteLength;
          held += chunk.byteLength;
          if (size > maxBytes) next(new ImportError(`This file is over the ${Math.floor(maxBytes / MB)} MB this server can read.`, 413));
          else if (held > maxHeld) next(new ImportError("The server is busy with other files. Try again in a moment.", 429));
          else next(null, chunk);
        },
      });
      const bytes = Readable.from((body ?? new Blob([]).stream()) as unknown as AsyncIterable<Uint8Array>);
      try {
        if (gzip) await pipeline(bytes, createGunzip(), counted, createWriteStream(path), { signal });
        else await pipeline(bytes, counted, createWriteStream(path), { signal });
        return { folder, path, size, release };
      } catch (error) {
        await release();
        throw error instanceof ImportError ? error : new ImportError("The upload was interrupted. Try again.");
      }
    },

    /** One file at a time, since each may use the memory and cores set aside for reading files. */
    async convert({ folder, path }: Received, source: Source, maxBytes: number, onStart: () => void, signal: AbortSignal): Promise<Parquet> {
      const before = turn;
      const done = Promise.withResolvers<void>();
      turn = done.promise;
      await before;
      try {
        if (signal.aborted) throw new ImportError("The upload was cancelled.");
        onStart();
        const format = fileFormatOf(source);
        let from = path;
        if (format.id === "excel") {
          from = join(folder, "sheet.csv");
          await convertWorkbook(path, from, source);
        }
        const to = join(folder, "data.parquet");
        const skip = format.id === "csv" || format.id === "tsv" ? noteLines(await Bun.file(path).slice(0, 64 * 1024).text()) : 0;
        try {
          await engine.toParquet(folder, format.select(from, { skip }), to, maxBytes, signal);
        } catch (error) {
          if (!(error instanceof Error && error.message.includes("parallel=false"))) throw error;
          await engine.toParquet(folder, format.select(from, { oneThread: true, skip }), to, maxBytes, signal);
        }
        const hash = createHash("sha256");
        await pipeline(createReadStream(to), hash);
        return { path: to, size: (await stat(to)).size, sha256: hash.digest("hex") };
      } catch (error) {
        if (signal.aborted) throw new ImportError("The upload was cancelled.");
        throw readingProblem(error, source.name);
      } finally {
        done.resolve();
      }
    },

    /** Under the key the stored data snapshot will have, so the first chart finds it already on this server. */
    async detect(workspaceId: string, parquet: Parquet): Promise<{ fields: Field[]; columns: string[]; rowCount: number }> {
      const snapshot = {
        key: `${workspaceId}/${parquet.sha256}`,
        download: (path: string) => copyFile(parquet.path, path).then(() => true),
      };
      const found = await detectFields((sql) => engine.queryRaw(snapshot, sql).result);
      if (found.fields.length === 0) throw new ImportError("The file has no columns.");
      return { ...found, columns: found.fields.map((field) => field.sourceName) };
    },
  };
}
