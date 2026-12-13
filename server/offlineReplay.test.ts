import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createReportSession } from "../src/app/session";
import { createEmptyReport } from "../src/document/factory";
import { createHttpFileRepository, createHttpReportRepository, type FetchLike } from "../src/persistence/httpRepositories";
import { createMemoryStore } from "../src/persistence/kvStore";
import { createUnsavedBuffer, type UnsavedRecord } from "../src/persistence/unsavedBuffer";
import { openDatabase, type Database } from "./db";
import { ORIGIN, startTestServer, type TestServer } from "./test/harness";

// The browser's half of "killing the server mid-edit loses nothing", against the real routes and a SQLite file:
// the app's report session (offline buffer, retry, replay) over the HTTP repositories, with the server stopped
// and started again under it.

const dirs: string[] = [];
const databases: Database[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((d) => d.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function openFile() {
  const dir = mkdtempSync(join(tmpdir(), "querycast-replay-"));
  dirs.push(dir);
  const database = await openDatabase({ kind: "sqlite", path: join(dir, "querycast.db") });
  databases.push(database);
  return database;
}

/** A network whose server can be stopped and started again, like `bun server/main.ts` being killed and rerun. */
function network(database: Database) {
  let server: TestServer | null = null;
  const net = {
    async start() {
      server = await startTestServer({ database });
    },
    stop() {
      server = null;
    },
    fetch: ((url, init) => {
      if (!server) return Promise.reject(new TypeError("fetch failed: ECONNREFUSED"));
      return server.fetch(url, init);
    }) as FetchLike,
  };
  return net;
}

function client(net: ReturnType<typeof network>, buffer = createUnsavedBuffer(createMemoryStore<UnsavedRecord>())) {
  const reports = createHttpReportRepository({ baseUrl: ORIGIN, fetch: net.fetch });
  const files = createHttpFileRepository({ baseUrl: ORIGIN, fetch: net.fetch });
  const session = createReportSession({ reports, files, buffer: () => buffer, retryDelayMs: () => 20 });
  return { reports, files, buffer, session };
}

const waitForStatus = (session: ReturnType<typeof createReportSession>, want: ReturnType<ReturnType<typeof createReportSession>["status"]>) =>
  session.status() === want
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        const off = session.subscribeStatus((status) => {
          if (status !== want) return;
          off();
          resolve();
        });
      });

describe("the server goes away mid-edit and comes back", () => {
  it("replays every change made while it was down", async () => {
    const database = await openFile();
    const net = network(database);
    await net.start();
    const { reports, session } = client(net);
    const created = await reports.create({ ...createEmptyReport(), name: "start" });
    session.activate(created);
    expect(await session.save({ ...created.report, name: "online edit" })).toEqual({ ok: true });

    net.stop();
    expect(await session.save({ ...created.report, name: "edit while down 1" })).toMatchObject({ ok: false, reason: "error" });
    expect(await session.save({ ...created.report, name: "edit while down 2" })).toMatchObject({ ok: false, reason: "error" });
    expect(session.status()).toBe("offline");

    await net.start();
    await waitForStatus(session, "saved");
    expect((await reports.get(created.id))?.name).toBe("edit while down 2");
    // The next edit carries on from the replayed rev: no conflict with itself.
    expect(await session.save({ ...created.report, name: "after" })).toEqual({ ok: true });
  });

  it("loses nothing when the tab also closes during the outage: a new session recovers from the buffer", async () => {
    const database = await openFile();
    const net = network(database);
    await net.start();
    const first = client(net);
    const created = await first.reports.create({ ...createEmptyReport(), name: "start" });
    first.session.activate(created);
    net.stop();
    await first.session.save({ ...created.report, name: "typed just before the crash" });
    // The tab is gone (its retry timer with it); only the IndexedDB buffer is left.
    first.session.activate(null);

    await net.start();
    const second = client(net, first.buffer);
    const loaded = (await second.reports.get(created.id))!;
    expect(loaded.name).toBe("start");
    const recovered = await second.session.recover(loaded);
    expect(recovered?.report.name).toBe("typed just before the crash");
    second.session.activate(recovered);
    expect(await second.session.replay()).toEqual({ ok: true });
    expect((await second.reports.get(created.id))?.name).toBe("typed just before the crash");
    expect(await second.buffer.get(created.id)).toBeUndefined();
  });

  it("returns the server's conflict, and overwrites nothing, when somebody else saved during the outage", async () => {
    const database = await openFile();
    const net = network(database);
    await net.start();
    const mine = client(net);
    const created = await mine.reports.create({ ...createEmptyReport(), name: "start" });
    mine.session.activate(created);
    net.stop();
    await mine.session.save({ ...created.report, name: "mine" });

    await net.start();
    const other = client(net);
    await other.reports.save(created.id, { ...created.report, name: "theirs" }, created.rev);

    await waitForStatus(mine.session, "error");
    expect((await mine.reports.get(created.id))?.name).toBe("theirs");
    expect(await mine.session.replay()).toMatchObject({ ok: false, reason: "conflict", currentRev: created.rev + 1 });
    expect((await mine.buffer.get(created.id))?.report.name).toBe("mine");
  });
});
