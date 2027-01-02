/**
 * What an editor sees of a local source besides charts. Only signed-in editors: a view link gets chart and control
 * results alone, never rows. The data snapshot read is one this server recorded for the source (`snapshotHashOf`).
 */
import { Hono, type Context } from "hono";
import { parseReport } from "../../src/document/serialize";
import { isLiveSource, type DataSource } from "../../src/document/types";
import { UNPACKED_PER_SNAPSHOT, type SourceDraftRequest, type UploadLine } from "../../src/data/sourceProfile";
import { allows } from "../access";
import type { AppBindings, AppDeps } from "../app";
import { PARQUET_TYPE } from "../blobs/kind";
import { ImportError, type Received } from "../duckdb/importer";
import { SnapshotQueryError, type Snapshot, type SnapshotEngine } from "../duckdb/engine";
import { cardinalitiesOf, detectFields, profileOf, sampleColumn, type RawQuery } from "../duckdb/profile";
import { draftProblem, snapshotHashOf, snapshotOf } from "../duckdb/service";
import { BlobDeleting, LimitExceeded, createLimits, stageBlobs, unstageBlobs } from "../limits";
import { checkedFields } from "../live/service";
import { WorkspaceGone, createReportStore } from "../reports/store";
import { SERVER_CREDENTIAL_OWNER } from "../google/credentials";
import { keeperToChange, SavedSourceRefusal } from "../sources/saved";
import { createGuard } from "./guard";
import { CROSS_SITE, crossSite } from "./google";

const NOT_FOUND = { error: "Report not found" } as const;
const NO_DATA = { error: "This source has no stored data yet." } as const;
const VIEW_ONLY = { error: "Only editors can see a source's data." } as const;
const PREFIX = "/api/reports/:reportId/sources/:dataSourceId";
const UPLOAD_ROUTE = `${PREFIX}/upload`;
const KEEP_ALIVE_MS = 10_000;

const PROBLEMS: Record<SnapshotQueryError["kind"], { status: 400 | 404 | 429; error: string }> = {
  missing: { status: 404, error: "This source's stored data is missing. Add its file again." },
  "too-large": { status: 400, error: "This data source is too large for this server." },
  "result-too-large": { status: 400, error: "This data source's values are too long to show." },
  timeout: { status: 400, error: "Reading this data source took too long." },
  busy: { status: 429, error: "The server is busy. Try again in a moment." },
  cancelled: { status: 400, error: "Reading this data source was cancelled." },
};

export function sourceRoutes(deps: AppDeps): Hono<AppBindings> {
  const app = new Hono<AppBindings>();
  const { db, blobs, log } = deps;
  const { snapshots: engine, importer } = deps;
  if (!engine || !importer) return app;
  const guard = createGuard(deps);
  const limits = createLimits(db, deps.settings, deps.extensions, deps.now);
  const now = deps.now ?? (() => new Date());

  type Asked = { engine: SnapshotEngine; snapshot: Snapshot; raw: RawQuery; body: SourceDraftRequest & Record<string, unknown>; fields: NonNullable<ReturnType<typeof checkedFields>> };

  /** Guards, finds the data, and words what goes wrong. */
  const answer = (read: (asked: Asked) => Promise<unknown>) => async (c: Context<AppBindings>) => {
    c.header("cache-control", "no-store");
    if (crossSite(c, deps.settings.baseUrl)) return c.json(CROSS_SITE, 403);
    const reportId = c.req.param("reportId")!;
    const dataSourceId = c.req.param("dataSourceId")!;
    const scope = await guard.report(c, reportId);
    if (!scope) return c.json(NOT_FOUND, 404);
    if (!allows(scope.access, "edit")) return c.json(VIEW_ONLY, 403);
    const body = await c.req.json<Asked["body"]>().catch(() => null);
    const fields = body && typeof body === "object" ? checkedFields(body.fields) : null;
    if (!body || fields === null) return c.json({ error: "Expected the source's fields." }, 400);
    const row =
      typeof body.versionId === "string"
        ? await db.selectFrom("report_versions").select("json").where("id", "=", body.versionId).where("report_id", "=", reportId).executeTakeFirst()
        : await db.selectFrom("reports").select("json").where("id", "=", reportId).executeTakeFirst();
    const parsed = row && parseReport(row.json);
    if (!parsed?.ok) return c.json(NOT_FOUND, 404);
    const saved = { report: parsed.report, workspaceId: scope.workspaceId };
    const sha256 = await snapshotHashOf(db, reportId, dataSourceId, saved, { wanted: typeof body.snapshot === "string" ? body.snapshot : undefined });
    if (!sha256) return c.json(NO_DATA, 404);
    const snapshot = snapshotOf(blobs, scope.workspaceId, sha256);
    const raw: RawQuery = (sql) => engine.queryRaw(snapshot, sql).result;
    const own = parsed.report.dataSources.find((source) => source.id === dataSourceId)?.fields ?? [];
    try {
      return c.json(await read({ engine, snapshot, raw, body, fields: fields ?? own }));
    } catch (error) {
      if (error instanceof SnapshotQueryError) {
        const problem = PROBLEMS[error.kind];
        return c.json({ error: problem.error }, problem.status);
      }
      const unreadable = draftProblem(error);
      if (unreadable) return c.json({ error: unreadable }, 400);
      log.error(`Data source ${dataSourceId} of report ${reportId}: ${error instanceof Error ? error.message : String(error)}`);
      return c.json({ error: "This source's data could not be read." }, 500);
    }
  };

  app.post(`${PREFIX}/profile`, answer(({ engine, snapshot, fields }) => profileOf(engine, snapshot, fields)));
  app.post(`${PREFIX}/cardinalities`, answer(async ({ engine, snapshot, fields, body }) => {
    const ids = Array.isArray(body.fieldIds) ? body.fieldIds.filter((id) => typeof id === "string") : [];
    return { counts: await cardinalitiesOf(engine, snapshot, fields, ids) };
  }));
  app.post(`${PREFIX}/sample`, answer(async ({ raw, body }) => ({ values: typeof body.column === "string" ? ((await sampleColumn(raw, body.column)) ?? []) : [] })));
  app.post(`${PREFIX}/fields`, answer(({ raw }) => detectFields(raw)));

  // The body is the file. Once it is here the answer streams `UploadLine`s, since reading a large file outlasts the time
  // a proxy or Bun lets a connection stay quiet.
  app.post(UPLOAD_ROUTE, async (c) => {
    c.header("cache-control", "no-store");
    if (crossSite(c, deps.settings.baseUrl)) return c.json(CROSS_SITE, 403);
    const { reportId, dataSourceId } = c.req.param();
    const scope = await guard.report(c, reportId!);
    if (!scope) return c.json(NOT_FOUND, 404);
    if (!allows(scope.access, "edit")) return c.json(VIEW_ONLY, 403);
    const { workspaceId } = scope;
    const principal = c.get("principal");
    const by = principal?.kind === "user" ? principal.userId : null;
    const change = { workspaceId, person: by ?? SERVER_CREDENTIAL_OWNER, manage: allows(scope.access, "manage"), fits: (ds: DataSource) => !isLiveSource(ds) };
    try {
      await keeperToChange(db, { reportId: reportId!, dataSourceId: dataSourceId!, ...change });
    } catch (error) {
      if (error instanceof SavedSourceRefusal) return c.json({ error: error.wording }, 403);
      throw error;
    }
    const { maxUploadBytes } = await limits.limits(workspaceId);
    const source = { name: c.req.query("name") || "file.csv", type: c.req.query("type") ?? "", sheet: c.req.query("sheet") };
    const gone = new AbortController();
    let file: Received;
    try {
      file = await importer.receive(c.req.raw.body, {
        gzip: c.req.query("gzip") === "1",
        maxBytes: maxUploadBytes * UNPACKED_PER_SNAPSHOT,
        owner: by ?? workspaceId,
        signal: AbortSignal.any([gone.signal, c.req.raw.signal]),
      });
    } catch (error) {
      if (error instanceof ImportError) return c.json({ error: error.wording }, error.status);
      throw error;
    }

    const read = async (send: (line: UploadLine) => void): Promise<UploadLine> => {
      const parquet = await importer.convert(file, source, maxUploadBytes * UNPACKED_PER_SNAPSHOT, () => send({ phase: "reading" }), gone.signal);
      const refused = (await limits.refuseUploadSize(workspaceId, parquet.size, "This file's data takes")) ?? ((await limits.isCounted(workspaceId, parquet.sha256)) ? null : await limits.refuseStorage(workspaceId, parquet.size));
      if (refused) return { error: refused.body.error };
      const { fields, columns, rowCount } = await importer.detect(workspaceId, parquet);
      if (gone.signal.aborted) return { error: "The upload was cancelled." };
      const staged = await stageBlobs(db, workspaceId, [{ sha256: parquet.sha256, size: parquet.size }], now);
      if (!staged) return { error: NOT_FOUND.error };
      const snapshot = { hash: parquet.sha256, rowCount, createdAt: now().toISOString() };
      try {
        await blobs.putFile({ workspaceId, sha256: parquet.sha256 }, parquet.path);
        const store = createReportStore(db, { blobs, workspaceId, now, guard: await limits.guardFor(workspaceId) });
        const stored = await store.putFile(reportId!, dataSourceId!, { name: `${dataSourceId}.parquet`, type: PARQUET_TYPE, sha256: parquet.sha256 }, by, {
          stagedIds: staged.map((s) => s.id),
          source: { ...change, data: { snapshot, rowCount, ...(c.req.query("replaces") === "1" && { fileName: source.name, workbookSheet: source.sheet }) } },
        });
        if (stored !== "ok") {
          await unstageBlobs(db, blobs, workspaceId, staged, now).catch(() => undefined);
          return { error: NOT_FOUND.error };
        }
      } catch (error) {
        await unstageBlobs(db, blobs, workspaceId, staged, now).catch(() => undefined);
        throw error;
      }
      return { done: true, fields, columns, snapshot };
    };
    const lines = new ReadableStream<Uint8Array>({
      async start(controller) {
        const write = (text: string) => {
          if (!gone.signal.aborted) controller.enqueue(new TextEncoder().encode(`${text}\n`));
        };
        const send = (line: UploadLine) => write(JSON.stringify(line));
        const alive = setInterval(() => write(""), KEEP_ALIVE_MS);
        send({ phase: "waiting" });
        try {
          send(await read(send));
        } catch (error) {
          if (error instanceof ImportError || error instanceof SavedSourceRefusal) send({ error: error.wording });
          else if (error instanceof LimitExceeded) send({ error: error.refusal.body.error });
          else if (error instanceof BlobDeleting) send({ error: "This file is being cleaned up. Try again in a moment." });
          else if (error instanceof WorkspaceGone) send(NOT_FOUND);
          else if (error instanceof SnapshotQueryError) send({ error: PROBLEMS[error.kind].error });
          else {
            log.error(`Upload for ${dataSourceId} of report ${reportId}: ${error instanceof Error ? error.message : String(error)}`);
            send({ error: "This file could not be read." });
          }
        } finally {
          clearInterval(alive);
          await file.release().catch(() => undefined);
          if (!gone.signal.aborted) controller.close();
        }
      },
      cancel: () => gone.abort(),
    });
    return c.body(lines, 200, { "content-type": "application/x-ndjson", "cache-control": "no-store, no-transform", "x-accel-buffering": "no" });
  });
  return app;
}
