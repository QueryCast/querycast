/**
 * The data snapshot stays the source of truth; a typed snapshot is derived from it. ENUM labels and the raw header travel in
 * the Parquet file's key-value metadata, so the report only carries `{hash, signature}` and nothing can get out of step with
 * the bytes.
 */
import { typedSnapshotFileId } from "../document/images";
import type { DataSource, TypedSnapshot } from "../document/types";
import { SNAPSHOT_TYPE } from "../persistence/httpRepositories";
import { sha256Hex } from "../persistence/sha256";
import { schemaSignature } from "./infer";
import { isSnapshotFile, snapshotFileName, SnapshotTooLargeError } from "./snapshots";

export { typedSnapshotFileId };

/** Bump when the typed table's meaning changes without a field changing (a new cast rule), so old typed snapshots stop matching. */
export const TYPED_SNAPSHOT_FORMAT = 1;

export const TYPED_META_KEY = "querycast";

export const typedSnapshotFileName = (dataSourceId: string) => `${dataSourceId}.typed.parquet`;

export const isTypedSnapshotFile = (file: File): boolean => isSnapshotFile(file) && /\.typed\.parquet$/i.test(file.name);

const MB = 1024 * 1024;

/** Two typed tables with the same signature cast the same raw strings the same way. */
export async function typedSignatureOf(schema: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(`typed-v${TYPED_SNAPSHOT_FORMAT}:${schema}`));
}

export function typedSignature(fields: DataSource["fields"]): Promise<string> {
  return typedSignatureOf(schemaSignature(fields));
}

export type TypedMeta = {
  version: typeof TYPED_SNAPSHOT_FORMAT;
  /** Repeated here so a file that was swapped under the report's reference is noticed. */
  signature: string;
  rawHash: string;
  columns: string[];
  enums: Record<string, string[]>;
  /** Left out when written while the raw table was not loaded; the counts then come from the raw table. */
  parseStats?: Record<string, { nonNullRaw: number; nonNullTyped: number }>;
};

export const encodeTypedMeta = (meta: TypedMeta): string => JSON.stringify(meta);

function isParseStats(value: unknown): value is NonNullable<TypedMeta["parseStats"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const count = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 0;
  return Object.values(value).every(
    (entry) => !!entry && typeof entry === "object" && count((entry as { nonNullRaw?: unknown }).nonNullRaw) && count((entry as { nonNullTyped?: unknown }).nonNullTyped),
  );
}

export function parseTypedMeta(text: string): TypedMeta {
  const meta = JSON.parse(text) as Partial<TypedMeta> | null;
  const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((item) => typeof item === "string");
  if (
    !meta ||
    meta.version !== TYPED_SNAPSHOT_FORMAT ||
    typeof meta.signature !== "string" ||
    typeof meta.rawHash !== "string" ||
    !isStrings(meta.columns) ||
    !meta.enums ||
    typeof meta.enums !== "object" ||
    !Object.values(meta.enums).every(isStrings) ||
    (meta.parseStats !== undefined && !isParseStats(meta.parseStats))
  ) {
    throw new Error("The typed snapshot's metadata is not in a format this version understands.");
  }
  return meta as TypedMeta;
}

export async function usableTypedSnapshot(source: Pick<DataSource, "fields" | "snapshot">): Promise<TypedSnapshot | null> {
  const typed = source.snapshot?.typed;
  if (!typed) return null;
  return typed.signature === (await typedSignature(source.fields)) ? typed : null;
}

export type StoredSourceDeps = {
  read(fileId: string): Promise<File | null>;
  readHash(fileId: string, expected: { sha256: string; name: string; type: string }): Promise<File | null>;
};

/**
 * Both snapshots are read by the hash the report records, so a report revision never opens bytes another tab registered
 * under the same file id.
 */
export async function readStoredSourceFile(source: Pick<DataSource, "id" | "fields" | "snapshot">, deps: StoredSourceDeps): Promise<File | null> {
  const typed = await usableTypedSnapshot(source);
  if (typed) {
    try {
      const file = await deps.readHash(typedSnapshotFileId(source.id), { sha256: typed.hash, name: typedSnapshotFileName(source.id), type: SNAPSHOT_TYPE });
      if (file) return file;
    } catch {
      // Fall back to the data snapshot below, which reports its own problems.
    }
  }
  return readDataSnapshotWith(source, deps);
}

export function readDataSnapshotWith(source: Pick<DataSource, "id" | "snapshot">, deps: StoredSourceDeps): Promise<File | null> {
  const hash = source.snapshot?.hash;
  if (!hash) return deps.read(source.id);
  return deps.readHash(source.id, { sha256: hash, name: snapshotFileName(source.id), type: SNAPSHOT_TYPE });
}

export type TypedSnapshotDeps = {
  exportParquet(dataSourceId: string): Promise<Uint8Array>;
  store(file: File): Promise<void>;
  /** `null` when the server did not say. */
  limitMb: number | null;
};

/** Nothing is uploaded when over the server's limit, and no reference comes back unless the upload finished. */
export async function uploadTypedSnapshot(source: { id: string; name: string }, deps: TypedSnapshotDeps): Promise<string> {
  const bytes = await deps.exportParquet(source.id);
  if (deps.limitMb !== null && bytes.byteLength > deps.limitMb * MB) {
    throw new SnapshotTooLargeError(bytes.byteLength, deps.limitMb, source.name);
  }
  const hash = await sha256Hex(bytes);
  await deps.store(new File([bytes as BlobPart], typedSnapshotFileName(source.id), { type: SNAPSHOT_TYPE }));
  return hash;
}
