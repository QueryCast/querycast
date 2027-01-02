import { parseReport, serializeReport } from "../document/serialize";
import type { Report } from "../document/types";
import { formatSaveError } from "./autosave";
import { applyBoundSources, readBoundSources } from "./boundSources";
import { takeEarlyFetch } from "./earlyFetch";
import { sha256Hex } from "./sha256";
import type {
  AiChange,
  AiChangeReports,
  FileRepository,
  ReportRepository,
  ReportSummary,
  ReportVersion,
  ReportVersionList,
  SaveResult,
  SharedReportSummary,
  StoredReport,
} from "./repositories";

// Sent as a header rather than a cookie so share links work cross-site and stay tab-scoped.
export const SHARE_TOKEN_HEADER = "X-QueryCast-Share-Token";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type HttpRepositoryOptions = {
  baseUrl?: string;
  fetch?: FetchLike;
  shareToken?: string | (() => string | null);
};

type Requester = (path: string, init?: RequestInit) => Promise<Response>;

function requester(options: HttpRepositoryOptions): Requester {
  const baseUrl = options.baseUrl ?? "";
  return async (path, init) => {
    const shareToken = typeof options.shareToken === "function" ? options.shareToken() : options.shareToken;
    let sent = init;
    if (shareToken) {
      const headers = new Headers(init?.headers);
      headers.set(SHARE_TOKEN_HEADER, shareToken);
      sent = { ...init, headers };
    }
    const canUseEarly =
      !options.fetch &&
      !baseUrl &&
      !shareToken &&
      (!sent?.method || sent.method === "GET") &&
      !sent?.headers &&
      !sent?.body &&
      !sent?.signal;
    const response = await ((canUseEarly && takeEarlyFetch(`get:${path}`)) || (options.fetch ?? globalThis.fetch.bind(globalThis))(`${baseUrl}${path}`, sent));
    // The session ended: reloading shows the sign-in page, which comes back here. Unsaved edits wait in the unsaved buffer.
    if (response.status === 401 && !shareToken && !options.fetch && typeof window !== "undefined") window.location.reload();
    return response;
  };
}

/** A workspace limit the server refused with, worded for the user. */
export class LimitError extends Error {
  constructor(
    message: string,
    readonly upgradeUrl?: string,
  ) {
    super(message);
  }
}

async function failure(res: Response, what: string): Promise<Error> {
  let detail = "";
  try {
    const body = (await res.json()) as { error?: unknown; limit?: unknown; upgradeUrl?: unknown };
    if (typeof body.error === "string" && body.limit === true) {
      return new LimitError(body.error, typeof body.upgradeUrl === "string" ? body.upgradeUrl : undefined);
    }
    if (typeof body.error === "string") detail = `: ${body.error}`;
  } catch {
  }
  return new Error(`${what} failed (${res.status})${detail}`);
}

const enc = encodeURIComponent;

export function toStored(body: ReportSummary & { report: unknown; bindings?: unknown }): StoredReport {
  const parsed = parseReport(JSON.stringify(body.report));
  if (!parsed.ok) throw new Error(`Report "${body.name}" could not be read: ${parsed.error}`);
  const { report: _raw, bindings: rawBindings, ...summary } = body;
  const bindings = readBoundSources(rawBindings);
  if (Object.keys(bindings).length === 0) return { ...summary, report: parsed.report };
  return { ...summary, report: applyBoundSources(parsed.report, bindings), bindings };
}

const JSON_HEADERS = { "content-type": "application/json" };
/** Browsers reject `fetch(..., { keepalive: true })` above 64 KiB; leave headroom for headers. */
const KEEPALIVE_MAX_BYTES = 60_000;
const SESSION_EXPIRED_MESSAGE = "Your session expired. Sign in again to save your changes.";

/** A success whose body never arrived is one: the save may have landed, and saving again finds out. */
const isTransientStatus = (status: number) => status < 400 || status === 408 || status === 429 || status >= 500;

async function parseSaveResponse(res: Response): Promise<SaveResult> {
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (body && typeof body === "object" && "ok" in body) {
    if (body.ok === true || body.reason === "conflict" || body.reason === "not-found") return body as SaveResult;
    if (body.reason === "error" && typeof body.error === "string") {
      return isTransientStatus(res.status)
        ? { ok: false, reason: "error", error: body.error }
        : { ok: false, reason: "error", error: body.error, retryable: false };
    }
  }
  if (res.status === 401) return { ok: false, reason: "error", error: SESSION_EXPIRED_MESSAGE, retryable: false };
  const message = typeof body?.error === "string" ? body.error : `The server answered ${res.status}.`;
  return isTransientStatus(res.status)
    ? { ok: false, reason: "error", error: message }
    : { ok: false, reason: "error", error: message, retryable: false };
}

export function createHttpReportRepository(options: HttpRepositoryOptions = {}): ReportRepository {
  const request = requester(options);
  return {
    async list() {
      const res = await request("/api/reports");
      if (!res.ok) throw await failure(res, "Listing reports");
      return (await res.json()) as ReportSummary[];
    },

    async get(id) {
      const res = await request(`/api/reports/${enc(id)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw await failure(res, "Opening the report");
      return toStored((await res.json()) as ReportSummary & { report: unknown });
    },

    async create(report: Report) {
      const res = await request("/api/reports", { method: "POST", headers: JSON_HEADERS, body: serializeReport(report) });
      if (!res.ok) throw await failure(res, "Creating the report");
      return toStored((await res.json()) as ReportSummary & { report: unknown });
    },

    async save(id, report, baseRev, saveOptions): Promise<SaveResult> {
      try {
        const serialized = serializeReport(report);
        const keepalive = Boolean(saveOptions?.keepalive) && new TextEncoder().encode(serialized).byteLength <= KEEPALIVE_MAX_BYTES;
        const res = await request(`/api/reports/${enc(id)}?baseRev=${baseRev}`, {
          method: "PUT",
          headers: JSON_HEADERS,
          body: serialized,
          ...(keepalive ? { keepalive: true } : {}),
        });
        return await parseSaveResponse(res);
      } catch (err) {
        return { ok: false, reason: "error", error: formatSaveError(err) };
      }
    },

    async rename(id, name) {
      const res = await request(`/api/reports/${enc(id)}`, { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ name }) });
      if (res.status === 404) return null;
      if (!res.ok) throw await failure(res, "Renaming the report");
      return (await res.json()) as ReportSummary;
    },

    async duplicate(id) {
      const res = await request(`/api/reports/${enc(id)}/duplicate`, { method: "POST" });
      if (res.status === 404) return null;
      if (!res.ok) throw await failure(res, "Duplicating the report");
      return (await res.json()) as ReportSummary;
    },

    async delete(id) {
      const res = await request(`/api/reports/${enc(id)}`, { method: "DELETE" });
      if (!res.ok) throw await failure(res, "Deleting the report");
    },

    async listShared() {
      const res = await request("/api/shared-reports");
      if (!res.ok) throw await failure(res, "Listing reports shared with you");
      return (await res.json()) as SharedReportSummary[];
    },

    async saveCopy(id) {
      const res = await request(`/api/reports/${enc(id)}/copy`, { method: "POST" });
      if (!res.ok) throw await failure(res, "Saving a copy");
      return (await res.json()) as ReportSummary;
    },

    async listVersions(id) {
      const res = await request(`/api/reports/${enc(id)}/versions`);
      if (!res.ok) throw await failure(res, "Listing versions");
      return (await res.json()) as ReportVersionList;
    },

    async getVersion(id, versionId) {
      const res = await request(`/api/reports/${enc(id)}/versions/${enc(versionId)}`);
      if (res.status === 404 || res.status === 403) return null;
      if (!res.ok) throw await failure(res, "Opening the version");
      const body = (await res.json()) as ReportSummary & { report: unknown; version: ReportVersion };
      return { ...toStored(body), version: body.version };
    },

    async restoreVersion(id, versionId, baseRev): Promise<SaveResult> {
      try {
        const res = await request(`/api/reports/${enc(id)}/versions/${enc(versionId)}/restore?baseRev=${baseRev}`, { method: "POST" });
        return await parseSaveResponse(res);
      } catch (err) {
        return { ok: false, reason: "error", error: formatSaveError(err) };
      }
    },

    async sync(id) {
      try {
        const res = await request(`/api/reports/${enc(id)}/sync`);
        return res.ok ? ((await res.json()) as { rev: number; changes: AiChange[] }) : null;
      } catch {
        return null;
      }
    },

    async getAiChange(id, changeId) {
      const res = await request(`/api/reports/${enc(id)}/ai-changes/${enc(changeId)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw await failure(res, "Loading the change");
      const body = (await res.json()) as Pick<AiChangeReports, "change" | "sources"> & { before: unknown; after: unknown };
      const [before, after] = [parseReport(JSON.stringify(body.before)), parseReport(JSON.stringify(body.after))];
      if (!before.ok || !after.ok) throw new Error("This change could not be read.");
      return { change: body.change, before: before.report, after: after.report, sources: body.sources };
    },

    async settleAiChange(id, changeId) {
      const res = await request(`/api/reports/${enc(id)}/ai-changes/${enc(changeId)}`, { method: "DELETE" });
      if (!res.ok) throw await failure(res, "Closing the change");
    },
  };
}

type SignedRequest = { url: string; method: string; headers: Record<string, string>; expiresAt: string };

type UploadAnswer = { exists: true } | ({ exists: false } & SignedRequest);

export const SNAPSHOT_TYPE = "application/vnd.apache.parquet";

export function createHttpFileRepository(options: HttpRepositoryOptions = {}): FileRepository {
  const request = requester(options);
  const doFetch = (url: string, init?: RequestInit) => (options.fetch ?? globalThis.fetch.bind(globalThis))(url, init);
  const resolve = (url: string) => (/^https?:\/\//i.test(url) ? url : `${options.baseUrl ?? ""}${url}`);
  const path = (reportId: string, fileId: string) => `/api/reports/${enc(reportId)}/files/${enc(fileId)}`;

  /** An import sends all its files at once, which can be more than the server takes together. */
  async function patiently(send: () => Promise<Response>): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const res = await send();
      if (res.status !== 429 || attempt >= 3) return res;
      const retryAfter = Number(res.headers.get("retry-after"));
      const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 60_000) : 1000;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  // Naming the report stores blobs in the report's workspace, which differs for shared-with-me edits.
  async function upload(reportId: string, bytes: Uint8Array, sha256: string, what: string): Promise<void> {
    const asked = await patiently(() => request("/api/blobs/uploads", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ sha256, size: bytes.byteLength, reportId }) }));
    if (!asked.ok) throw await failure(asked, what);
    const answer = (await asked.json()) as UploadAnswer;
    if (answer.exists) return;
    const sent = await doFetch(resolve(answer.url), { method: answer.method, headers: answer.headers, body: bytes as BodyInit });
    if (!sent.ok) throw await failure(sent, what);
  }

  return {
    async put(reportId, fileId, file) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const sha256 = await sha256Hex(bytes);
      const record = { sha256, name: file.name, type: file.type };
      let proof: string | undefined;
      const what = file.type === SNAPSHOT_TYPE ? "Saving the data snapshot" : "Saving the file";
      // Registering fails with 409 when "already stored" was stale (cleanup ran in between), or when the bytes are data
      // this person can't read, such as a deleted source's in an export of theirs: show that they have them.
      for (let attempt = 0; ; attempt++) {
        await upload(reportId, bytes, sha256, what);
        const res = await patiently(() => request(path(reportId, fileId), { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify({ ...record, proof }) }));
        if (res.ok) return;
        if (res.status !== 409 || attempt > 0) throw await failure(res, what);
        const { code } = (await res.json().catch(() => ({}))) as { code?: unknown };
        if (code === "prove") proof = await sha256Hex(new Uint8Array(await new Blob([reportId, file]).arrayBuffer()));
      }
    },

    async get(reportId, fileId) {
      const res = await request(path(reportId, fileId));
      if (res.status === 404) return null;
      if (!res.ok) throw await failure(res, "Opening the file");
      const record = (await res.json()) as { name: string; type: string; download: SignedRequest };
      const bytes = await doFetch(resolve(record.download.url), { method: record.download.method, headers: record.download.headers });
      if (bytes.status === 404) return null;
      if (!bytes.ok) throw await failure(bytes, record.type === SNAPSHOT_TYPE ? "Opening the data snapshot" : "Opening the file");
      return new File([await bytes.arrayBuffer()], record.name, { type: record.type });
    },

    async delete(reportId, fileId) {
      const res = await request(path(reportId, fileId), { method: "DELETE" });
      if (!res.ok) throw await failure(res, "Deleting the file");
    },

    async has(sha256) {
      const res = await request(`/api/blobs/${enc(sha256)}`);
      if (!res.ok && res.status !== 404) throw await failure(res, "Importing the report");
      return res.ok;
    },

    async getByHash(sha256, name, type, reportId) {
      const res = await request(`/api/blobs/${enc(sha256)}${reportId ? `?report=${enc(reportId)}` : ""}`);
      if (res.status === 404) return null;
      if (!res.ok) throw await failure(res, "Opening the file");
      const signed = (await res.json()) as SignedRequest;
      const bytes = await doFetch(resolve(signed.url), { method: signed.method, headers: signed.headers });
      if (bytes.status === 404) return null;
      if (!bytes.ok) throw await failure(bytes, type === SNAPSHOT_TYPE ? "Opening the data snapshot" : "Opening the file");
      return new File([await bytes.arrayBuffer()], name, { type });
    },

    async list(reportId) {
      const res = await request(`/api/reports/${enc(reportId)}/files`);
      if (!res.ok) throw await failure(res, "Listing files");
      return (await res.json()) as string[];
    },
  };
}
