/**
 * A refresh publishes in one transaction, only if its lock token still matches, the binding's revision is unchanged,
 * the credential is still at the revision that minted the token, and its user still edits the report. Logs never carry
 * tokens or sheet titles. See docs/internals/06_google-credentials.md.
 */

import { createHash, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { sheetValuesToTable } from "../../src/data/sheetValues";
import { textTableToParquet } from "../../src/data/textParquet";
import type { Principal } from "../access";
import { holdBlobs, referencesOf, writeRefs } from "../blobs/refs";
import type { BlobStore } from "../blobs/blobStore";
import type { AuthMode } from "../settings";
import type { ExpressionBuilder } from "kysely";
import type { Db, Schema } from "../db/schema";
import { holdWorkspace } from "../db/workspaceLock";
import { CredentialUnavailable, type Credentials } from "../google/credentials";
import { DRIVE_FILE_SCOPE, GoogleError, type GoogleApi } from "../google/google";
import { createTokenMinter, type AccessTokenCache } from "../google/tokenCache";
import { LimitExceeded, stageBlobs, unstageBlobs, type Limits, type StagedBlob } from "../limits";
import type { Logger } from "../log";
import { isBrokenReason, isCredentialReason, type BrokenReason, type RefreshReason } from "../../src/data/refreshRules";
import { credentialStillEdits } from "./editAccess";
import { ImportError, type Importer } from "../duckdb/importer";
import { PublicSheetError, type PublicSheetReader } from "../google/publicSheet";
import { bindingFor, isSameBinding, brokenReasonOf, isPublicSheet, retryAfter, type Binding } from "./store";

export const REFRESH_NOW_COOLDOWN_SECONDS = 60;
/** A process that dies mid-refresh frees the binding when this runs out. */
export const LOCK_SECONDS = 5 * 60;
/** Waited after a Google 429 that named no `Retry-After`. */
export const DEFAULT_RATE_LIMIT_SECONDS = 60;
export const DEFAULT_MAX_QUEUED = 20;
const PUBLIC_FETCH_TIMEOUT_MS = 60_000;

/** `user:<id>`, `implicit`, or `share-link:<id>`. */
export type RefreshTrigger = string;

export function triggerOf(principal: Principal): RefreshTrigger {
  switch (principal.kind) {
    case "user":
      return `user:${principal.userId}`;
    case "share-link":
      return `share-link:${principal.linkId}`;
    default:
      return principal.kind;
  }
}

export type PublishRejection = "binding_changed" | "lock_lost" | "credential_changed" | "not_editor";

export type RefreshResult =
  | { outcome: "updated" | "unchanged"; hash: string; rowCount: number; checkedAt: string }
  | { outcome: "failed"; reason: FailureReason; retryAfterSeconds?: number }
  | { outcome: "rejected"; reason: PublishRejection };

export type FailureReason = RefreshReason;

export type StartResult =
  /** `done` never rejects. */
  | { kind: "started"; done: Promise<RefreshResult> }
  /** `done` is absent when another instance holds the lock. */
  | { kind: "refreshing"; done?: Promise<RefreshResult> }
  | { kind: "cooldown" | "backoff"; retryAfterSeconds: number }
  | { kind: "broken"; reason: BrokenReason };

export type RefresherDeps = {
  db: Db;
  /** Absent when Google connection isn't set up: only public sheets refresh. */
  google?: { api: GoogleApi; credentials: Credentials; tokenCache?: AccessTokenCache };
  publicSheets?: { read: PublicSheetReader; importer: Importer };
  blobs: Pick<BlobStore, "put" | "putFile" | "delete">;
  limits: Pick<Limits, "refuseSheet" | "guardFor">;
  log: Logger;
  auth: AuthMode;
  now: () => Date;
  maxRefreshBytes: number;
  concurrency?: number;
  maxQueued?: number;
  /** Someone the allow-list no longer admits keeps edit access only through an in-force grant, not their membership. */
  admits?: (email: string) => boolean;
};

export type Refresher = ReturnType<typeof createRefresher>;

const iso = (ms: number) => new Date(ms).toISOString();
const secondsUntil = (now: Date, when: string) => Math.max(1, Math.ceil((Date.parse(when) - now.getTime()) / 1000));

function limiter(size: number, maxQueued: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  async function run<T>(job: () => Promise<T>): Promise<T> {
    if (running >= size) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
      return await job();
    } finally {
      running--;
      waiting.shift()?.();
    }
  }
  return Object.assign(run, { full: () => running >= size && waiting.length >= maxQueued });
}

export function createRefresher(deps: RefresherDeps) {
  const { db, google, publicSheets, blobs, log, now } = deps;
  const minter = google && createTokenMinter({ credentials: google.credentials, api: google.api, cache: google.tokenCache, log });
  const run = limiter(Math.max(1, deps.concurrency ?? 2), Math.max(0, deps.maxQueued ?? DEFAULT_MAX_QUEUED));
  const inFlight = new Map<string, Promise<RefreshResult>>();

  function blocked(binding: Binding, at: Date, manual: boolean): StartResult | null {
    if (binding.status === "broken") return { kind: "broken", reason: brokenReasonOf(binding, false) ?? "credential_broken" };
    if (binding.lockUntil && binding.lockUntil > at.toISOString()) return { kind: "refreshing", done: inFlight.get(binding.id) };
    if (binding.backoffUntil && binding.backoffUntil > at.toISOString()) return { kind: "backoff", retryAfterSeconds: secondsUntil(at, binding.backoffUntil) };
    // "Refresh now" skips the failure backoff; its cooldown and Google's 429 still hold.
    const retry = manual ? null : retryAfter(binding);
    if (retry && retry > at.toISOString()) return { kind: "backoff", retryAfterSeconds: secondsUntil(at, retry) };
    if (manual && binding.refreshRequestedAt) {
      const until = iso(Date.parse(binding.refreshRequestedAt) + REFRESH_NOW_COOLDOWN_SECONDS * 1000);
      if (until > at.toISOString()) return { kind: "cooldown", retryAfterSeconds: secondsUntil(at, until) };
    }
    return null;
  }

  /** Race-safe across instances: the conditional update on the lock decides. */
  async function start(binding: Binding, trigger: RefreshTrigger, options: { manual?: boolean; startsCooldown?: boolean } = {}): Promise<StartResult> {
    const manual = Boolean(options.manual);
    const startsCooldown = manual || Boolean(options.startsCooldown);
    const at = now();
    const reason = blocked(binding, at, manual);
    if (reason) return reason;
    const token = randomUUID();
    const nowIso = at.toISOString();
    const cooldownStart = iso(at.getTime() - REFRESH_NOW_COOLDOWN_SECONDS * 1000);
    let take = db
      .updateTable("sheet_bindings")
      .set({ lock_token: token, lock_until: iso(at.getTime() + LOCK_SECONDS * 1000), ...(startsCooldown && { refresh_requested_at: nowIso }) })
      .where("id", "=", binding.id)
      .where("revision", "=", binding.revision)
      .where("status", "=", "active")
      .where((eb) => eb.or([eb("lock_until", "is", null), eb("lock_until", "<=", nowIso)]))
      .where((eb) => eb.or([eb("backoff_until", "is", null), eb("backoff_until", "<=", nowIso)]));
    if (manual) take = take.where((eb) => eb.or([eb("refresh_requested_at", "is", null), eb("refresh_requested_at", "<=", cooldownStart)]));
    const taken = Number((await take.executeTakeFirst()).numUpdatedRows) > 0;
    if (!taken) {
      const current = await bindingFor(db, binding.reportId, binding.dataSourceId);
      if (!current) return { kind: "refreshing" };
      return blocked(current, at, manual) ?? { kind: "refreshing", done: inFlight.get(binding.id) };
    }
    // Another refresh may have stored newer data since the caller read the binding.
    const current = await bindingFor(db, binding.reportId, binding.dataSourceId);
    const locked = { ...(isSameBinding(current, binding) ? current : binding), lockToken: token };
    const job = run.full() ? refresh(locked, trigger, { noCapacity: true }) : run(() => refresh(locked, trigger));
    const done = job.finally(() => inFlight.delete(binding.id));
    inFlight.set(binding.id, done);
    return { kind: "started", done };
  }

  async function refresh(binding: Binding, trigger: RefreshTrigger, options: { noCapacity?: boolean } = {}): Promise<RefreshResult> {
    let result: RefreshResult;
    // A failure is recorded only while this is still the stored credential revision.
    let startRevision: number | null | undefined;
    const recordAs = (reason: FailureReason, retryAfterSeconds?: number) =>
      recordFailure(binding, reason, startRevision, retryAfterSeconds).catch((err) =>
        log.error(`sheet refresh ${binding.id}: recording the failure: ${String(err)}`),
      );
    try {
      if (options.noCapacity) throw new NoCapacity();
      // Only delete a pre-existing uploaded copy if it is still the same row when we publish, never a newer tab upload.
      const fileBefore = await db
        .selectFrom("report_files")
        .select(["sha256", "created_at"])
        .where("workspace_id", "=", binding.workspaceId)
        .where("report_id", "=", binding.reportId)
        .where("file_id", "=", binding.dataSourceId)
        .executeTakeFirst();
      if (isPublicSheet(binding)) {
        result = await fetchAndPublishPublic(binding, fileBefore);
      } else {
        startRevision = (await google?.credentials.get(binding.credentialUserId))?.revision ?? null;
        result = await fetchAndPublish(binding, fileBefore);
      }
      if (result.outcome === "rejected" && result.reason === "not_editor") {
        await recordAs("error");
      } else if (result.outcome === "rejected") {
        await release(binding);
      }
    } catch (error) {
      const retryAfterSeconds = error instanceof GoogleError || error instanceof PublicSheetError ? error.retryAfterSeconds : undefined;
      result = { outcome: "failed", reason: failureReasonOf(error), ...(retryAfterSeconds && { retryAfterSeconds }) };
      if (result.reason === "error") log.error(`sheet refresh ${binding.id}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      await recordAs(result.reason, result.retryAfterSeconds);
    }
    audit(binding, trigger, result);
    return result;
  }

  /** A sheet under the byte limit can still hold too much to convert. */
  const tooLarge = (error: unknown) => (error instanceof ImportError && error.status === 413 ? new PublicSheetError("sheet_too_large") : error);

  type PriorFile = { sha256: string; created_at: string } | undefined;

  async function fetchAndPublishPublic(binding: Binding, fileBefore: PriorFile): Promise<RefreshResult> {
    if (!publicSheets) throw new Error("Public sheets need the query engine");
    const { read, importer } = publicSheets;
    const maxBytes = deps.maxRefreshBytes;
    const signal = AbortSignal.timeout(PUBLIC_FETCH_TIMEOUT_MS);
    const body = await read(binding, { maxBytes, signal });
    const file = await importer.receive(body, { gzip: false, maxBytes, maxHeld: Infinity, owner: `refresh:${binding.workspaceId}`, signal }).catch((error: unknown) => {
      throw error instanceof ImportError && error.status !== 413 ? new PublicSheetError("unavailable") : tooLarge(error);
    });
    try {
      if (file.size === 0) throw new EmptySheet();
      const parquet = await importer.convert(file, { name: "sheet.csv", type: "text/csv" }, maxBytes, () => {}, new AbortController().signal);
      const { rowCount } = await importer.detect(binding.workspaceId, parquet);
      return await store(binding, { hash: parquet.sha256, size: parquet.size, rowCount, fileBefore, put: (key) => blobs.putFile(key, parquet.path) });
    } catch (error) {
      throw tooLarge(error);
    } finally {
      await file.release();
    }
  }

  async function store(
    binding: Binding,
    read: { hash: string; size: number; rowCount: number; fileBefore: PriorFile; put: (key: { workspaceId: string; sha256: string }) => Promise<unknown>; credentialRevision?: number },
  ): Promise<RefreshResult> {
    const { put, ...next } = read;
    const changed = next.hash !== binding.snapshotHash;
    let staged: StagedBlob[] = [];
    if (changed) {
      const noRoom = await deps.limits.refuseSheet(binding.workspaceId, binding.reportId, binding.dataSourceId, next);
      if (noRoom) throw new LimitExceeded(noRoom);
      const reserved = await stageBlobs(db, binding.workspaceId, [{ sha256: next.hash, size: next.size }], now);
      if (!reserved) return { outcome: "rejected", reason: "binding_changed" };
      staged = reserved;
    }
    const checkedAt = now().toISOString();
    let rejected: PublishRejection | null;
    try {
      if (changed) await put({ workspaceId: binding.workspaceId, sha256: next.hash });
      rejected = await publish(binding, { ...next, checkedAt, changed }, staged);
    } catch (error) {
      await unstageBlobs(db, blobs, binding.workspaceId, staged, now).catch(() => undefined);
      throw error;
    }
    if (rejected) {
      await unstageBlobs(db, blobs, binding.workspaceId, staged, now).catch(() => undefined);
      return { outcome: "rejected", reason: rejected };
    }
    return { outcome: changed ? "updated" : "unchanged", hash: next.hash, rowCount: next.rowCount, checkedAt };
  }

  async function fetchAndPublish(binding: Binding, fileBefore: PriorFile): Promise<RefreshResult> {
    if (!google || !minter) throw new Error("Google connection is not set up");
    if (!(await credentialStillEditsReport(db, binding))) return { outcome: "rejected", reason: "not_editor" };
    const { values, credentialRevision } = await minter.withAccessToken(
      binding.credentialUserId,
      async (token, revision) => ({
        values: await google.api.fetchValues(token.accessToken, binding.fileId, binding.range, { maxBytes: deps.maxRefreshBytes }),
        credentialRevision: revision,
      }),
      { requiredScope: DRIVE_FILE_SCOPE, scope: DRIVE_FILE_SCOPE },
    );
    const table = sheetValuesToTable(values);
    if (table.columns.length === 0) throw new EmptySheet();
    const bytes = textTableToParquet(table, { compress: (page) => gzipSync(page) });
    const hash = createHash("sha256").update(bytes).digest("hex");
    return store(binding, { hash, size: bytes.byteLength, rowCount: table.rows.length, fileBefore, put: (key) => blobs.put(key, bytes), credentialRevision });
  }

  function credentialStillEditsReport(trx: Db, binding: Binding): Promise<boolean> {
    return credentialStillEdits(trx, { auth: deps.auth, ...(deps.admits && { admits: deps.admits }), now }, {
      credentialOwner: binding.credentialUserId,
      reportId: binding.reportId,
      workspaceId: binding.workspaceId,
    });
  }

  async function publish(
    started: Binding,
    next: { hash: string; rowCount: number; size: number; fileBefore: PriorFile; checkedAt: string; changed: boolean; credentialRevision?: number },
    staged: readonly StagedBlob[],
  ): Promise<PublishRejection | null> {
    const guard = next.changed ? await deps.limits.guardFor(started.workspaceId) : undefined;
    const write = async (trx: Db): Promise<PublishRejection | null> => {
      const row = await trx.selectFrom("sheet_bindings").select(["report_id", "revision", "lock_token"]).where("id", "=", started.id).executeTakeFirst();
      if (!row || Number(row.revision) !== started.revision) return "binding_changed";
      if (row.lock_token !== started.lockToken) return "lock_lost";
      // Its source may have been saved for other reports while the sheet was read, which moves the binding.
      const binding = { ...started, reportId: row.report_id };
      if (!isPublicSheet(binding)) {
        const credential = await trx
          .selectFrom("google_credentials")
          .select(["status", "revision"])
          .where("user_id", "=", binding.credentialUserId)
          .executeTakeFirst();
        if (!credential || credential.status !== "active" || Number(credential.revision) !== next.credentialRevision) return "credential_changed";
        if (!(await credentialStillEditsReport(trx, binding))) return "not_editor";
      }
      if (next.changed) {
        await trx
          .insertInto("blobs")
          .values({ workspace_id: binding.workspaceId, sha256: next.hash, size: next.size, kind: "snapshot", created_at: next.checkedAt })
          .onConflict((oc) => oc.columns(["workspace_id", "sha256"]).doNothing())
          .execute();
      }
      const updated = await trx
        .updateTable("sheet_bindings")
        .set({
          ...(next.changed && { snapshot_hash: next.hash }),
          row_count: next.rowCount,
          last_checked_at: next.checkedAt,
          lock_token: null,
          lock_until: null,
          failure_count: 0,
          broken_reason: null,
          updated_at: next.checkedAt,
        })
        .where("id", "=", binding.id)
        .where("revision", "=", binding.revision)
        .where("lock_token", "=", binding.lockToken)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) === 0) return "lock_lost";
      if (next.changed) await holdBlobs(trx, binding.workspaceId, binding.reportId, [next.hash]);
      // The binding owns this source's live snapshot now: drop any uploaded copy (unless an image widget shares the id)
      // and refresh advisory report refs.
      const report = await trx
        .selectFrom("reports")
        .select("json")
        .where("workspace_id", "=", binding.workspaceId)
        .where("id", "=", binding.reportId)
        .executeTakeFirst();
      const usedByImage = report ? referencesOf(report.json).imageFileIds.includes(binding.dataSourceId) : false;
      if (!usedByImage && next.fileBefore) {
        await trx
          .deleteFrom("report_files")
          .where("workspace_id", "=", binding.workspaceId)
          .where("report_id", "=", binding.reportId)
          .where("file_id", "=", binding.dataSourceId)
          .where("sha256", "=", next.fileBefore.sha256)
          .where("created_at", "=", next.fileBefore.created_at)
          .execute();
      }
      if (next.changed) {
        if (report) await writeRefs(trx, binding.workspaceId, binding.reportId, { kind: "report", id: binding.reportId }, report.json);
        if (staged.length > 0) {
          await trx.deleteFrom("pending_uploads").where("id", "in", staged.map((s) => s.id)).execute();
        }
      }
      return null;
    };
    return db.transaction().execute(async (trx) => {
      if (!(await holdWorkspace(trx, started.workspaceId))) return "binding_changed";
      return guard ? guard(trx, () => write(trx)) : write(trx);
    });
  }

  async function release(binding: Binding, extra: { backoff_until?: string } = {}): Promise<void> {
    await db
      .updateTable("sheet_bindings")
      .set({ lock_token: null, lock_until: null, ...extra })
      .where("id", "=", binding.id)
      .where("lock_token", "=", binding.lockToken)
      .execute();
  }

  /**
   * Applied only while the credential is still at `credentialRevision` (`null`: still not connected), so a late failure
   * never lands on a binding whose credential was reconnected since; `undefined` (failed before reading it) checks
   * nothing.
   */
  async function recordFailure(binding: Binding, reason: FailureReason, credentialRevision: number | null | undefined, retryAfterSeconds?: number): Promise<void> {
    const at = now();
    const atIso = at.toISOString();
    const owner = binding.credentialUserId;
    const lasting = isBrokenReason(reason);
    const credentialGuard = (eb: ExpressionBuilder<Schema, "sheet_bindings">) => {
      if (credentialRevision === undefined) return eb.lit(true);
      const row = eb.selectFrom("google_credentials").where("google_credentials.user_id", "=", owner);
      return credentialRevision === null ? eb.not(eb.exists(row.select("google_credentials.user_id"))) : eb(row.select("google_credentials.revision"), "=", credentialRevision);
    };
    const updated = await db
      .updateTable("sheet_bindings")
      .set((eb) => ({
        lock_token: null,
        lock_until: null,
        failure_count: eb("failure_count", "+", 1),
        last_failure_at: atIso,
        updated_at: atIso,
        ...(lasting && { status: "broken" as const }),
        // Another sheet on the same credential may have just broken this one: that reason stays.
        broken_reason: lasting ? reason : eb.case().when("status", "=", "active").then(isPublicSheet(binding) || reason === "storage_full" ? reason : null).else(eb.ref("broken_reason")).end(),
        ...(reason === "rate_limited" && { backoff_until: iso(at.getTime() + (retryAfterSeconds ?? DEFAULT_RATE_LIMIT_SECONDS) * 1000) }),
      }))
      .where("id", "=", binding.id)
      .where("lock_token", "=", binding.lockToken)
      .where(credentialGuard)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) === 0) {
      await release(binding);
      return;
    }
    if (isCredentialReason(reason)) {
      await db
        .updateTable("sheet_bindings")
        .set({ status: "broken", broken_reason: reason, last_failure_at: atIso, updated_at: atIso })
        .where("credential_user_id", "=", owner)
        .where("status", "=", "active")
        .where(credentialGuard)
        .execute();
    }
  }

  function audit(binding: Binding, trigger: RefreshTrigger, result: RefreshResult): void {
    const outcome = result.outcome === "failed" || result.outcome === "rejected" ? `${result.outcome}:${result.reason}` : result.outcome;
    const line = {
      binding: binding.id,
      file: binding.fileId,
      trigger,
      outcome,
      rows: "rowCount" in result ? result.rowCount : null,
    };
    log.info(`sheet refresh ${JSON.stringify(line)}`);
  }

  return {
    start,
    async idle(): Promise<void> {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
    },
  };
}

class EmptySheet extends Error {}
class NoCapacity extends Error {}

function failureReasonOf(error: unknown): FailureReason {
  if (error instanceof PublicSheetError) return error.reason;
  if (error instanceof EmptySheet) return "empty";
  if (error instanceof LimitExceeded) return "storage_full";
  if (error instanceof NoCapacity) return "no_capacity";
  if (error instanceof GoogleError) return error.kind === "unauthorized" ? "no_access" : error.kind;
  if (error instanceof CredentialUnavailable) {
    if (error.reason === "not_connected") return "not_connected";
    if (error.reason === "missing_scope") return "credential_broken";
    return error.detail ?? "credential_broken";
  }
  return "error";
}
