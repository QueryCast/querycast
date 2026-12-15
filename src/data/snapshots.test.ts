import { expect, it } from "vitest";
import { isSnapshotFile } from "./snapshots";

it("tells a stored snapshot by its type, so a Parquet file the user adds is not taken for one", () => {
  expect(isSnapshotFile(new File(["x"], "a.parquet"))).toBe(false);
  expect(isSnapshotFile(new File(["x"], "blob", { type: "application/vnd.apache.parquet" }))).toBe(true);
  expect(isSnapshotFile(new File(["a,b"], "a.csv", { type: "text/csv" }))).toBe(false);
});
