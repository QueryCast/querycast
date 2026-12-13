import { expect, it, vi } from "vitest";
import { query } from "../data/duckdb";
import { useQueryStore } from "./store";

vi.mock("../data/duckdb", () => ({ query: vi.fn() }));

it("keeps recently reused results when the cache reaches capacity", async () => {
  const { runQuery, invalidateAll } = useQueryStore.getState();
  const before = { columns: ["value"], rows: [[1]] };
  const after = { columns: ["value"], rows: [[2]] };
  invalidateAll();
  vi.mocked(query).mockResolvedValue(before);
  try {
    const hot = "SELECT 1";
    const cold = "SELECT 2";
    await runQuery(hot);
    await runQuery(cold);
    for (let i = 3; i <= 1_000; i++) await runQuery(`SELECT ${i}`);

    vi.mocked(query).mockResolvedValue(after);
    expect(await runQuery(hot)).toMatchObject({ result: before });
    await runQuery("SELECT 1001");
    expect(await runQuery(hot)).toMatchObject({ result: before });
    expect(await runQuery(cold)).toMatchObject({ result: after });
  } finally {
    invalidateAll();
  }
});
