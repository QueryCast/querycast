import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import { resetDatabaseForTests, UNSAVED_STORE } from "./idb";
import { createIdbStore, createMemoryStore } from "./kvStore";
import { createUnsavedBuffer, type UnsavedRecord } from "./unsavedBuffer";

describe("unsaved buffer", () => {
  it("keeps the latest document and the rev it was saved against, per report", async () => {
    const buffer = createUnsavedBuffer(createMemoryStore<UnsavedRecord>(), () => new Date("2026-01-01T00:00:00Z"));
    const a = createEmptyReport("A");
    await buffer.put(a.id, a, 3);
    await buffer.put(a.id, { ...a, name: "A2" }, 3);
    const b = createEmptyReport("B");
    await buffer.put(b.id, b, 1);

    const got = await buffer.get(a.id);
    expect(got).toMatchObject({ baseRev: 3, savedAt: "2026-01-01T00:00:00.000Z" });
    expect(got?.report.name).toBe("A2");
    expect((await buffer.ids()).sort()).toEqual([a.id, b.id].sort());
  });

  it("forgets a report's entry on delete, and a missing one is undefined", async () => {
    const buffer = createUnsavedBuffer(createMemoryStore<UnsavedRecord>());
    const a = createEmptyReport("A");
    expect(await buffer.get(a.id)).toBeUndefined();
    await buffer.put(a.id, a, 1);
    await buffer.delete(a.id);
    expect(await buffer.get(a.id)).toBeUndefined();
    await buffer.delete(a.id);
  });

  it("leaves an unreadable entry alone rather than throwing", async () => {
    const store = createMemoryStore<UnsavedRecord>();
    await store.put("x", { json: "{not json", baseRev: 1, savedAt: "" });
    const buffer = createUnsavedBuffer(store);
    expect(await buffer.get("x")).toBeUndefined();
    expect(await buffer.ids()).toEqual(["x"]);
  });
});

describe("unsaved buffer over IndexedDB", () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    resetDatabaseForTests();
  });

  it("survives a fresh connection (a reload)", async () => {
    const a = createEmptyReport("A");
    await createUnsavedBuffer(createIdbStore<UnsavedRecord>(UNSAVED_STORE)).put(a.id, { ...a, name: "kept" }, 7);
    resetDatabaseForTests();
    const got = await createUnsavedBuffer(createIdbStore<UnsavedRecord>(UNSAVED_STORE)).get(a.id);
    expect(got?.report.name).toBe("kept");
    expect(got?.baseRev).toBe(7);
  });
});
