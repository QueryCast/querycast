import { describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import { createMemoryStore } from "../persistence/kvStore";
import { createLocalFileRepository, type FileRecord } from "../persistence/localFiles";
import { createLocalReportRepository, type StoredReportRecord } from "../persistence/localReports";
import { createUnsavedBuffer, type UnsavedRecord } from "../persistence/unsavedBuffer";
import { createReportSession } from "./session";

function setup(withBuffer = true) {
  const files = createLocalFileRepository(createMemoryStore<FileRecord>());
  const reports = createLocalReportRepository({ store: createMemoryStore<StoredReportRecord>(), files });
  const buffer = createUnsavedBuffer(createMemoryStore<UnsavedRecord>());
  const session = createReportSession({ reports, files, buffer: () => (withBuffer ? buffer : null) });
  return { reports, buffer, session };
}

async function openedThenChangedElsewhere(env: ReturnType<typeof setup>) {
  const stored = await env.reports.create(createEmptyReport("Shared"));
  env.session.activate(stored);
  await env.reports.save(stored.id, { ...stored.report, name: "Theirs" }, stored.rev);
  return stored;
}

describe("a save that conflicts", () => {
  it("is kept as a pending conflict naming the current rev, and told to subscribers", async () => {
    const env = setup();
    const seen: unknown[] = [];
    env.session.subscribeConflict((c) => seen.push(c));
    expect(env.session.conflict()).toBeNull();

    const stored = await openedThenChangedElsewhere(env);
    await env.session.save({ ...stored.report, name: "Mine" });

    expect(env.session.conflict()).toEqual({ currentRev: stored.rev + 1 });
    expect(seen).toEqual([{ currentRev: stored.rev + 1 }]);
  });

  it("is also pending when an offline replay conflicts", async () => {
    const env = setup();
    const stored = await env.reports.create(createEmptyReport("Shared"));
    env.session.activate(stored);
    await env.buffer.put(stored.id, { ...stored.report, name: "Mine" }, stored.rev);
    await env.reports.save(stored.id, { ...stored.report, name: "Theirs" }, stored.rev);

    expect(await env.session.replay()).toMatchObject({ ok: false, reason: "conflict" });
    expect(env.session.conflict()).toEqual({ currentRev: stored.rev + 1 });
  });

  it("is cleared by opening another report", async () => {
    const env = setup();
    const stored = await openedThenChangedElsewhere(env);
    await env.session.save({ ...stored.report, name: "Mine" });
    env.session.activate(null);
    expect(env.session.conflict()).toBeNull();
  });
});

describe.each([
  ["with the offline buffer", true],
  ["without one (the static app)", false],
])("resolving a conflict %s", (_name, withBuffer) => {
  async function conflicted() {
    const env = setup(withBuffer);
    const stored = await openedThenChangedElsewhere(env);
    const mine = { ...stored.report, name: "Mine" };
    await env.session.save(mine);
    return { ...env, stored, mine };
  }

  it("Reload discards this tab's changes and hands back the current report", async () => {
    const { session, reports, buffer, stored } = await conflicted();
    const current = await session.reload();
    expect(current).toMatchObject({ id: stored.id, name: "Theirs", rev: stored.rev + 1 });
    expect(session.conflict()).toBeNull();
    expect(session.status()).toBe("saved");
    expect(await buffer.get(stored.id)).toBeUndefined();
    expect((await reports.get(stored.id))?.name).toBe("Theirs");
    expect(await session.save({ ...current!.report, name: "Next" })).toEqual({ ok: true });
  });

  it("Save as copy keeps both: theirs stays on the report, mine goes to a new report", async () => {
    const { session, reports, buffer, stored, mine } = await conflicted();
    const copy = await session.saveAsCopy({ ...mine, name: "Mine, edited" });
    expect(copy.ok).toBe(true);
    if (!copy.ok) return;
    expect(copy.id).not.toBe(stored.id);
    expect((await reports.get(stored.id))?.name).toBe("Theirs");
    expect((await reports.get(copy.id))?.name).toBe("Mine, edited (copy)");
    expect(await buffer.get(stored.id)).toBeUndefined();
    expect(session.conflict()).toBeNull();
    expect((await reports.list()).map((r) => r.name).sort()).toEqual(["Mine, edited (copy)", "Theirs"]);
  });
});

describe("a conflicting report whose copy cannot be made", () => {
  it("keeps the conflict and the buffered change, and says why", async () => {
    const env = setup();
    const stored = await openedThenChangedElsewhere(env);
    const mine = { ...stored.report, name: "Mine" };
    await env.session.save(mine);
    vi.spyOn(env.reports, "duplicate").mockResolvedValueOnce(null);
    const copy = await env.session.saveAsCopy(mine);
    expect(copy.ok).toBe(false);
    expect(env.session.conflict()).not.toBeNull();
    expect((await env.buffer.get(stored.id))?.report.name).toBe("Mine");
  });
});
