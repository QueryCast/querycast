import { describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import { createMemoryStore } from "../persistence/kvStore";
import { createMemoryRepositories } from "../test/memoryRepositories";
import { createUnsavedBuffer, type UnsavedRecord } from "../persistence/unsavedBuffer";
import { createReportSession } from "./session";

function setup() {
  const { files, reports } = createMemoryRepositories();
  const buffer = createUnsavedBuffer(createMemoryStore<UnsavedRecord>());
  const session = createReportSession({ reports, files, buffer });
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

describe("resolving a conflict", () => {
  async function conflicted() {
    const env = setup();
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

  it("Save as copy uses saveCopy instead of duplicate for an edit-link collaborator", async () => {
    const env = setup();
    const created = await env.reports.create(createEmptyReport("Shared"));
    env.session.activate({ ...created, access: { role: "edit", manage: false } });
    await env.reports.save(created.id, { ...created.report, name: "Theirs" }, created.rev);
    const mine = { ...created.report, pages: [...created.report.pages, { id: "p_mine", name: "Mine", widgets: [] }] };
    await env.session.save(mine);

    const dupSpy = vi.spyOn(env.reports, "duplicate");
    const copySpy = vi.spyOn(env.reports, "saveCopy");
    const copy = await env.session.saveAsCopy(mine);
    expect(copy.ok).toBe(true);
    expect(dupSpy).not.toHaveBeenCalled();
    expect(copySpy).toHaveBeenCalledWith(created.id);
    if (!copy.ok) return;
    expect((await env.reports.get(copy.id))?.report.pages.map((p) => p.name)).toContain("Mine");
    expect(env.session.conflict()).toBeNull();
    expect(await env.buffer.get(created.id)).toBeUndefined();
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
