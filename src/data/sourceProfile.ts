/** What the server tells an editor about a local source's data, besides query results. Imported by the server. */
import type { DataSnapshot, Field } from "../document/types";
import type { QueryResult } from "../query/result";

/** `nonNullRaw - nonNullTyped` = values that failed to parse; text fields never fail, so theirs are equal. */
export type ParseStats = Record<string, { nonNullRaw: number; nonNullTyped: number }>;

/** `columns`: what the data has, which may not be what the fields name. */
export type SourceProfile = { preview: QueryResult; parseStats: ParseStats; columns: string[] };

/** The editor's draft of the source. `snapshot` and `versionId` are as in `LiveRequestBase`. */
export type SourceDraftRequest = { fields?: Field[]; snapshot?: string; versionId?: string };

export const PREVIEW_ROWS = 20;
export const SAMPLE_SIZE = 2000;

/** One JSON object per line while the server reads an uploaded file. Blank lines only keep the connection open. */
export type UploadLine = { phase: "waiting" | "reading" } | ({ done: true } & UploadedFile) | { error: string };
export type UploadedFile = { fields: Field[]; columns: string[]; snapshot: DataSnapshot };

/** A file may be this many times the size its data snapshot may be: text shrinks when stored. */
export const UNPACKED_PER_SNAPSHOT = 4;
