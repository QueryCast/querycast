import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import { createHttpReportRepository } from "../persistence/httpRepositories";
import { createMemoryStore } from "../persistence/kvStore";
import { createMemoryRepositories } from "../test/memoryRepositories";
import type { ReportRepository, SaveResult } from "../persistence/repositories";
import { createUnsavedBuffer, type UnsavedRecord } from "../persistence/unsavedBuffer";
import { createReportSession, type SaveStatus } from "./session";

function setup() {
  const { files, reports: real } = createMemoryRepositories();
  const net = { down: false, saveCalls: 0 };
  const reports: ReportRepository = {
    ...real,
    async get(id) {
      if (net.down) throw new Error("Opening the report failed: Failed to fetch");
      return real.get(id);
    },
    async save(id, report, baseRev): Promise<SaveResult> {
      net.saveCalls++;
      if (net.down) return { ok: false, reason: "error", error: "Failed to fetch" };
      return real.save(id, report, baseRev);
    },
  };
  const buffer = createUnsavedBuffer(createMemoryStore<UnsavedRecord>());
  const session = createReportSession({ reports, files, buffer, retryDelayMs: () => 1000 });
  const statuses: SaveStatus[] = [];
  session.subscribeStatus((s) => statuses.push(s));
  return { real, reports, buffer, session, net, statuses };
}

async function opened(env: ReturnType<typeof setup>, name = "R") {
  const stored = await env.real.create(createEmptyReport(name));
  env.session.activate(stored);
  return stored;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("save status", () => {
  it("goes saving then saved on a good save", async () => {
    const env = setup();
    const stored = await opened(env);
    const done = env.session.save({ ...stored.report, name: "a" });
    expect(env.session.status()).toBe("saving");
    expect(await done).toEqual({ ok: true });
    expect(env.session.status()).toBe("saved");
    expect(env.statuses).toEqual(["saving", "saved"]);
  });

  it("goes offline when the server cannot be reached, and keeps the change on this device", async () => {
    const env = setup();
    const stored = await opened(env);
    env.net.down = true;
    const result = await env.session.save({ ...stored.report, name: "while offline" });
    expect(result).toMatchObject({ ok: false, reason: "error" });
    expect(env.session.status()).toBe("offline");
    const kept = await env.buffer.get(stored.id);
    expect(kept?.report.name).toBe("while offline");
    expect(kept?.baseRev).toBe(stored.rev);
  });

  it("clears the buffer once the server has the change", async () => {
    const env = setup();
    const stored = await opened(env);
    await env.session.save({ ...stored.report, name: "a" });
    expect(await env.buffer.get(stored.id)).toBeUndefined();
  });
});

describe("replay", () => {
  it("retries by itself and, when the server is back, saves the latest edit and goes back to saved", async () => {
    const env = setup();
    const stored = await opened(env);
    env.net.down = true;
    await env.session.save({ ...stored.report, name: "one" });
    await env.session.save({ ...stored.report, name: "two" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(env.session.status()).toBe("offline");

    env.net.down = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(env.session.status()).toBe("saved");
    expect((await env.real.get(stored.id))?.name).toBe("two");
    expect(await env.buffer.get(stored.id)).toBeUndefined();
  });

  it("stops retrying once the report is saved", async () => {
    const env = setup();
    const stored = await opened(env);
    env.net.down = true;
    await env.session.save({ ...stored.report, name: "x" });
    env.net.down = false;
    await vi.advanceTimersByTimeAsync(1500);
    const calls = env.net.saveCalls;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(env.net.saveCalls).toBe(calls);
  });

  it("a normal save after an outage carries the new edit and clears the buffer", async () => {
    const env = setup();
    const stored = await opened(env);
    env.net.down = true;
    await env.session.save({ ...stored.report, name: "one" });
    env.net.down = false;
    expect(await env.session.save({ ...stored.report, name: "two" })).toEqual({ ok: true });
    expect((await env.real.get(stored.id))?.name).toBe("two");
    expect(await env.buffer.get(stored.id)).toBeUndefined();
    expect(env.session.status()).toBe("saved");
  });

  it("recovers a buffered edit after a reload and replays it against the rev it was made on", async () => {
    const env = setup();
    const stored = await opened(env);
    env.net.down = true;
    await env.session.save({ ...stored.report, name: "lost on reload?" });

    env.net.down = false;
    const again = await env.real.get(stored.id);
    const fresh = createReportSession({ reports: env.reports, files: createMemoryRepositories().files, buffer: env.buffer });
    expect(again?.name).toBe(stored.name);
    const recovered = await fresh.recover(again!);
    expect(recovered?.report.name).toBe("lost on reload?");
    expect(recovered?.rev).toBe(stored.rev);
    fresh.activate(recovered);
    expect(await fresh.replay()).toEqual({ ok: true });
    expect((await env.real.get(stored.id))?.name).toBe("lost on reload?");
    expect(await env.buffer.get(stored.id)).toBeUndefined();
  });

  it("opens the buffered copy when the server cannot be reached, shows offline, and sends it when the server returns", async () => {
    const env = setup();
    const stored = await opened(env);
    env.net.down = true;
    await env.session.save({ ...stored.report, name: "written offline" });

    env.session.activate(null);
    const fresh = createReportSession({ reports: env.reports, files: createMemoryRepositories().files, buffer: env.buffer, retryDelayMs: () => 1000 });
    await expect(env.reports.get(stored.id)).rejects.toThrow();
    const recovered = await fresh.recoverOffline(stored.id);
    expect(recovered).toMatchObject({ id: stored.id, name: "written offline", rev: stored.rev });
    expect(recovered?.report.name).toBe("written offline");
    fresh.activate(recovered);
    expect(await fresh.replay()).toMatchObject({ ok: false, reason: "error" });
    expect(fresh.status()).toBe("offline");

    env.net.down = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(fresh.status()).toBe("saved");
    expect((await env.real.get(stored.id))?.name).toBe("written offline");
    expect(await env.buffer.get(stored.id)).toBeUndefined();
  });

  it("has no offline copy of a report nothing was buffered for", async () => {
    const env = setup();
    const stored = await opened(env);
    expect(await env.session.recoverOffline(stored.id)).toBeNull();
  });

  it("recover returns null when nothing is buffered", async () => {
    const env = setup();
    const stored = await opened(env);
    expect(await env.session.recover(stored)).toBeNull();
    expect(await env.session.replay()).toBeNull();
  });
});

describe("conflicts are reported, never swallowed or overwritten", () => {
  it("replay returns the repository's conflict result and keeps the buffered change", async () => {
    const env = setup();
    const stored = await opened(env);
    env.net.down = true;
    await env.session.save({ ...stored.report, name: "mine" });
    await env.real.save(stored.id, { ...stored.report, name: "theirs" }, stored.rev);
    env.net.down = false;

    const result = await env.session.replay();
    expect(result).toMatchObject({ ok: false, reason: "conflict", currentRev: stored.rev + 1 });
    expect((await env.real.get(stored.id))?.name).toBe("theirs");
    expect((await env.buffer.get(stored.id))?.report.name).toBe("mine");
    expect(env.session.status()).toBe("error");
  });

  it("a conflicting save returns reason and currentRev too", async () => {
    const env = setup();
    const stored = await opened(env);
    await env.real.save(stored.id, { ...stored.report, name: "theirs" }, stored.rev);
    const result = await env.session.save({ ...stored.report, name: "mine" });
    expect(result).toMatchObject({ ok: false, reason: "conflict", currentRev: stored.rev + 1 });
  });

  it("does not retry on a conflict", async () => {
    const env = setup();
    const stored = await opened(env);
    await env.real.save(stored.id, { ...stored.report, name: "theirs" }, stored.rev);
    await env.session.save({ ...stored.report, name: "mine" });
    const calls = env.net.saveCalls;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(env.net.saveCalls).toBe(calls);
  });

  it("treats a save whose reply was lost as saved: the server already holds exactly that document", async () => {
    const env = setup();
    const stored = await opened(env);
    const edited = { ...stored.report, name: "reached the server" };
    await env.real.save(stored.id, edited, stored.rev);
    await env.buffer.put(stored.id, edited, stored.rev);

    expect(await env.session.replay()).toEqual({ ok: true });
    expect(env.session.status()).toBe("saved");
    expect(await env.buffer.get(stored.id)).toBeUndefined();
    expect(await env.session.save({ ...edited, name: "next" })).toEqual({ ok: true });
  });

  it("shows permanent HTTP refusals (403, 413, 401) without retrying, while 429/408/5xx stay offline and retry", async () => {
    let nextStatus = 413;
    let nextBody: Record<string, unknown> = { ok: false, reason: "error", error: "This is larger than the server accepts." };
    let calls = 0;
    const reports = createHttpReportRepository({
      fetch: async () => {
        calls++;
        if (nextStatus === 200) {
          return new Response(
            JSON.stringify({ ok: true, summary: { id: "r1", name: "Fixed", rev: 2, createdAt: "", updatedAt: "" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify(nextBody), { status: nextStatus, headers: { "content-type": "application/json" } });
      },
    });
    const { files } = createMemoryRepositories();
    const buffer = createUnsavedBuffer(createMemoryStore<UnsavedRecord>());
    const session = createReportSession({ reports, files, buffer, retryDelayMs: () => 500 });
    const base = { ...createEmptyReport("Draft"), id: "r1" };
    session.activate({ id: "r1", name: "Draft", rev: 1, createdAt: "", updatedAt: "", report: base });

    // Permanent 413 refusal: status is "error", message is preserved, no retry loop, edit stays buffered.
    const r413 = await session.save({ ...base, name: "Too big" });
    expect(r413).toEqual({ ok: false, reason: "error", retryable: false, error: "This is larger than the server accepts." });
    expect(session.status()).toBe("error");
    expect((await buffer.get("r1"))?.report.name).toBe("Too big");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(1);

    // Permanent 403 refusal: no retry loop.
    nextStatus = 403;
    nextBody = { ok: false, reason: "error", error: "Only the report's owner can rename it" };
    const r403 = await session.save({ ...base, name: "Renamed" });
    expect(r403).toEqual({ ok: false, reason: "error", retryable: false, error: "Only the report's owner can rename it" });
    expect(session.status()).toBe("error");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(2);

    // Permanent 401 refusal: clear sign-in message, no retry loop, edit stays buffered.
    nextStatus = 401;
    nextBody = { error: "Unauthorized" };
    const r401 = await session.save({ ...base, name: "Signed out" });
    expect(r401).toMatchObject({ ok: false, reason: "error", retryable: false, error: expect.stringMatching(/session expired/i) });
    expect(session.status()).toBe("error");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(3);

    // Transient 429 stays offline and retries until the cause clears.
    nextStatus = 429;
    nextBody = { ok: false, reason: "error", error: "Too many requests" };
    const r429 = await session.save({ ...base, name: "Fixed" });
    expect(r429).toEqual({ ok: false, reason: "error", error: "Too many requests" });
    expect(session.status()).toBe("offline");
    nextStatus = 200;
    await vi.advanceTimersByTimeAsync(500);
    expect(session.status()).toBe("saved");
    expect(await buffer.get("r1")).toBeUndefined();
  });
});

describe("quick reload & unreferenced-file cleanup protection", () => {
  const parquet = () => new File(["PAR1"], "sales.parquet", { type: "application/vnd.apache.parquet" });
  const withSource = (report: ReturnType<typeof createEmptyReport>, dsId: string) => ({
    ...report,
    dataSources: [{ id: dsId, name: "Sales", kind: "csv" as const, fileName: "sales.csv", fields: [] }],
  });

  it("buffers the document referencing a new file before registering the file", async () => {
    const { files, reports: real } = createMemoryRepositories();
    const buffer = createUnsavedBuffer(createMemoryStore<UnsavedRecord>());
    const events: string[] = [];
    const trackedBuffer = {
      ...buffer,
      async put(reportId: string, report: ReturnType<typeof createEmptyReport>, baseRev: number) {
        events.push("buffer.put");
        return buffer.put(reportId, report, baseRev);
      },
    };
    const trackedFiles = {
      ...files,
      async put(reportId: string, fileId: string, file: File) {
        events.push("files.put");
        return files.put(reportId, fileId, file);
      },
    };
    const session = createReportSession({ reports: real, files: trackedFiles, buffer: trackedBuffer });
    const stored = await real.create(createEmptyReport("Fresh"));
    session.activate(stored);

    const updated = withSource(stored.report, "ds_new");
    await session.cacheFile(updated, "ds_new", parquet());

    expect(events).toEqual(["buffer.put", "files.put"]);
    expect((await buffer.get(stored.id))?.report.dataSources.map((d) => d.id)).toEqual(["ds_new"]);
  });

  it("pruneFiles never deletes a file referenced by a pending buffered save", async () => {
    const { files, reports: real } = createMemoryRepositories();
    const buffer = createUnsavedBuffer(createMemoryStore<UnsavedRecord>());
    const session = createReportSession({ reports: real, files, buffer });
    const stored = await real.create(createEmptyReport("Pending"));
    session.activate(stored);

    const pendingReport = withSource(stored.report, "ds_pending");
    await buffer.put(stored.id, pendingReport, stored.rev);
    await files.put(stored.id, "ds_pending", parquet());
    await files.put(stored.id, "ds_orphan", parquet());

    await session.pruneFiles(() => stored.report);
    expect(await files.list(stored.id)).toEqual(["ds_pending"]);
  });

  it("flushOnUnload buffers immediately and triggers a keepalive save without waiting for queued work", async () => {
    const { files, reports: real } = createMemoryRepositories();
    const buffer = createUnsavedBuffer(createMemoryStore<UnsavedRecord>());
    let releaseFilePut!: () => void;
    const blockingFiles = {
      ...files,
      put: () => new Promise<void>((resolve) => (releaseFilePut = resolve)),
    };
    const keepaliveCalls: boolean[] = [];
    const reports: ReportRepository = {
      ...real,
      async save(id, report, baseRev, options) {
        keepaliveCalls.push(Boolean(options?.keepalive));
        return real.save(id, report, baseRev, options);
      },
    };
    const session = createReportSession({ reports, files: blockingFiles, buffer });
    const stored = await real.create(createEmptyReport("Unload"));
    session.activate(stored);

    const upload = session.cacheFile(stored.report, "ds_slow", parquet());
    const edited = withSource(stored.report, "ds_unload");
    session.flushOnUnload(edited);
    await Promise.resolve();
    await Promise.resolve();

    expect((await buffer.get(stored.id))?.report.dataSources.map((d) => d.id)).toEqual(["ds_unload"]);
    expect(keepaliveCalls).toEqual([true]);

    releaseFilePut();
    await upload;
  });
});
