import { describe, expect, it } from "vitest";
import { createEmptyReport } from "./factory";
import { importedReportId, isUuidv7, newReportId } from "./uuid";

describe("report ids", () => {
  it("a new report gets a UUIDv7", () => {
    expect(isUuidv7(createEmptyReport().id)).toBe(true);
    expect(isUuidv7(newReportId())).toBe(true);
  });

  it("an imported report keeps a UUIDv7 it has and gets a new one for an older id", () => {
    const own = newReportId();
    expect(importedReportId(own)).toBe(own);
    const imported = importedReportId("report_k3j4h5g6f7");
    expect(imported).not.toBe("report_k3j4h5g6f7");
    expect(isUuidv7(imported)).toBe(true);
  });

  it("does not take other UUID versions or arbitrary strings for UUIDv7", () => {
    expect(isUuidv7("550e8400-e29b-41d4-a716-446655440000")).toBe(false);
    expect(isUuidv7("report_abc")).toBe(false);
  });
});
