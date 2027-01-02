import { describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import type { Report } from "../document/types";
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

    expect(env.session.conflict()).toEqual({ currentRev: stored.rev + 1, clashes: ["The report's name"] });
    expect(seen).toEqual([{ currentRev: stored.rev + 1, clashes: ["The report's name"] }]);
  });

  it("is also pending when an offline replay conflicts", async () => {
    const env = setup();
    const stored = await env.reports.create(createEmptyReport("Shared"));
    env.session.activate(stored);
    await env.buffer.put(stored.id, { ...stored.report, name: "Mine" }, stored.rev);
    await env.reports.save(stored.id, { ...stored.report, name: "Theirs" }, stored.rev);

    expect(await env.session.replay()).toMatchObject({ ok: false, reason: "conflict" });
    expect(env.session.conflict()).toEqual({ currentRev: stored.rev + 1, clashes: ["The report's name"] });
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

describe("edits from two places", () => {
  const page = (id: string) => ({ id, name: id, widgets: [] });
  const withPage = (report: Report, id: string): Report => ({ ...report, pages: [...report.pages, page(id)] });
  const pagesOf = (report: Report | undefined) => report?.pages.map((p) => p.id).slice(1).sort();

  /** A session that shows a report, as the editor does. */
  async function editor() {
    const { files, reports } = createMemoryRepositories();
    const buffer = createUnsavedBuffer(createMemoryStore<UnsavedRecord>());
    const stored = await reports.create(createEmptyReport("Shared"));
    let shown = stored.report;
    const session = createReportSession({ reports, files, buffer, open: { current: () => shown, takeIn: (_base, _remote, merged) => void (shown = merged) } });
    session.activate(stored);
    const elsewhere = async (change: (report: Report) => Report) => {
      const now = (await reports.get(stored.id))!;
      await reports.save(stored.id, change(now.report), now.rev);
    };
    return { reports, buffer, session, stored, elsewhere, shown: () => shown, edit: (change: (report: Report) => Report) => (shown = change(shown)) };
  }

  it("merges a save that finds the report changed, including what was typed while it was on its way", async () => {
    const { session, reports, buffer, stored, elsewhere, shown, edit } = await editor();
    await elsewhere((r) => withPage(r, "theirs"));
    const saving = session.save(edit((r) => withPage(r, "mine")));
    edit((r) => withPage(r, "later"));
    expect(await saving).toEqual({ ok: true });

    expect(session.conflict()).toBeNull();
    expect(pagesOf(shown())).toEqual(["later", "mine", "theirs"]);
    expect(pagesOf((await reports.get(stored.id))?.report)).toEqual(["later", "mine", "theirs"]);
    expect(await buffer.get(stored.id)).toBeUndefined();
  });

  it("brings another save into the open report without saving again, and keeps an edit that isn't saved yet", async () => {
    const { session, reports, stored, elsewhere, shown, edit } = await editor();
    await elsewhere((r) => withPage(r, "theirs"));
    await session.sync();
    expect(pagesOf(shown())).toEqual(["theirs"]);
    const save = vi.spyOn(reports, "save");
    expect(await session.save(shown())).toEqual({ ok: true });
    expect(save).not.toHaveBeenCalled();
    save.mockRestore();

    edit((r) => withPage(r, "mine"));
    await elsewhere((r) => ({ ...r, name: "Renamed" }));
    await session.sync();
    expect(shown().name).toBe("Renamed");
    expect(await session.save(shown())).toEqual({ ok: true });
    expect(pagesOf((await reports.get(stored.id))?.report)).toEqual(["mine", "theirs"]);
  });

  it("doesn't undo what was taken in while a save waited its turn", async () => {
    const { session, reports, stored, elsewhere, shown, edit } = await editor();
    await elsewhere((r) => withPage(r, "theirs"));
    const get = reports.get;
    let save: ReturnType<typeof session.save> | undefined;
    reports.get = async (id) => {
      reports.get = get;
      const newer = await get(id);
      save = session.save(edit((r) => withPage(r, "mine")));
      return newer;
    };
    await session.sync();
    expect(await save).toEqual({ ok: true });
    expect(pagesOf(shown())).toEqual(["mine", "theirs"]);
    expect(pagesOf((await reports.get(stored.id))?.report)).toEqual(["mine", "theirs"]);
  });

  it.each([["local", "Mine"], ["remote", "Theirs"]] as const)("settles a clash with %s and keeps the rest of both", async (prefer, name) => {
    const { session, reports, stored, elsewhere, edit } = await editor();
    await elsewhere((r) => ({ ...withPage(r, "theirs"), name: "Theirs" }));
    await session.save(edit((r) => ({ ...withPage(r, "mine"), name: "Mine" })));
    expect(session.conflict()?.clashes).toEqual(["The report's name"]);

    expect(await session.resolveConflict(prefer)).toEqual({ ok: true });
    expect(session.conflict()).toBeNull();
    const saved = (await reports.get(stored.id))!.report;
    expect(saved.name).toBe(name);
    expect(pagesOf(saved)).toEqual(["mine", "theirs"]);
  });

  it("merges an edit brought back from this device with what was saved since", async () => {
    const env = await editor();
    await env.buffer.put(env.stored.id, withPage(env.stored.report, "offline"), env.stored.rev, env.stored.report);
    await env.elsewhere((r) => withPage(r, "theirs"));
    const recovered = (await env.session.recover((await env.reports.get(env.stored.id))!))!;
    env.session.activate(recovered);
    env.edit(() => recovered.report);
    expect(await env.session.replay()).toEqual({ ok: true });
    expect(pagesOf((await env.reports.get(env.stored.id))?.report)).toEqual(["offline", "theirs"]);
  });

  it("never saves one report's edit to another opened while it waited", async () => {
    const { session, reports, stored } = await editor();
    const other = await reports.create(createEmptyReport("Other"));
    const saves = [session.save(withPage(stored.report, "first")), session.save(withPage(stored.report, "second"))];
    session.activate(other);
    expect((await Promise.all(saves)).map(({ ok }) => ok)).toEqual([true, false]);
    expect((await reports.get(other.id))?.report).toEqual(other.report);
  });

  it.each(["never arrived", "landed without an answer"])("doesn't bring back an edit that was undone after its save %s", async (how) => {
    const { session, reports, stored, shown, edit } = await editor();
    const { save } = reports;
    reports.save = async (...args) => {
      if (how !== "never arrived") await save(...args);
      return { ok: false, reason: "error", error: "offline" };
    };
    expect((await session.save(edit((r) => withPage(r, "undone")))).ok).toBe(false);
    reports.save = save;
    expect(await session.recover(stored)).not.toBeNull();
    expect(await session.save(edit(() => stored.report))).toEqual({ ok: true });
    await session.sync();
    expect(pagesOf(shown())).toEqual([]);
    expect(pagesOf((await reports.get(stored.id))?.report)).toEqual([]);
    expect(await session.recover(stored)).toBeNull();
  });

  it("keeps the copy of a newer edit when an older save finishes", async () => {
    const { session, reports, buffer, stored, edit } = await editor();
    const save = reports.save;
    reports.save = async (id, report, rev, options) => {
      if (!options?.keepalive) session.flushOnUnload(edit((r) => withPage(r, "newer")));
      return options?.keepalive ? { ok: false, reason: "error", error: "gone" } : save(id, report, rev);
    };
    const older = edit((r) => withPage(r, "older"));
    await session.save(older);
    expect(pagesOf((await buffer.get(stored.id))?.report)).toEqual(["newer", "older"]);
    // The page stayed open, and the newer edit was undone.
    reports.save = save;
    expect(await session.save(edit(() => older))).toEqual({ ok: true });
    expect(pagesOf((await reports.get(stored.id))?.report)).toEqual(["older"]);
    expect(await session.recover(stored)).toBeNull();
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
