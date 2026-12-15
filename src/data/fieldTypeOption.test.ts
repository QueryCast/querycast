import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import { useDocumentStore } from "../document/store";

const { sample } = vi.hoisted(() => ({ sample: vi.fn() }));
vi.mock("./sourceQueries", () => ({ fetchColumnSample: sample, fetchDetectedFields: vi.fn() }));
vi.mock("../app/library", () => ({ libraryMode: () => "server" }));
import { changeFieldTypeOption } from "./actions";

const current = () => useDocumentStore.getState().report.dataSources[0]!;

beforeEach(() => {
  sample.mockReset();
  const report = createEmptyReport("Types");
  report.dataSources = [
    {
      id: "ds_t",
      name: "Sales",
      kind: "csv",
      fileName: "sales.csv",
      fields: [{ id: "region", name: "Region", sourceName: "Region", type: "text", role: "dimension" }],
      snapshot: { hash: "a".repeat(64), rowCount: 3, createdAt: "2026-11-25T10:00:00.000Z" },
    },
  ];
  useDocumentStore.getState().loadReport(report);
});

describe("changing a field's type", () => {
  it("picking the field's current type again cancels an earlier pick still reading its sample", async () => {
    let release!: (v: string[]) => void;
    sample.mockImplementation(() => new Promise<string[]>((resolve) => (release = resolve)));
    const slow = changeFieldTypeOption("ds_t", "region", "currency");
    // Text is still the field's type, so this pick changes nothing itself, but the user chose Text last.
    await changeFieldTypeOption("ds_t", "region", "text");
    release(["$1"]);
    await slow;
    expect(current().fields[0]).toMatchObject({ type: "text" });
    expect(current().fields[0]!.semantic).toBeUndefined();
  });

  it("picking a semantic type sets the physical type, the semantic type and the currency code in one undo step", async () => {
    sample.mockResolvedValue(["€12", "€3,50"]);
    const before = useDocumentStore.getState().history.past.length;
    await changeFieldTypeOption("ds_t", "region", "currency");
    expect(current().fields[0]).toMatchObject({ type: "number", semantic: "currency", currency: "EUR", decimalSeparator: ",", typeOverridden: true });
    expect(useDocumentStore.getState().history.past.length).toBe(before + 1);
    useDocumentStore.getState().undo();
    expect(current().fields[0]).toMatchObject({ type: "text" });
    expect(current().fields[0]!.semantic).toBeUndefined();
  });

  it("a later pick wins over an earlier one still reading its sample", async () => {
    let release!: (v: string[]) => void;
    sample.mockImplementation(() => new Promise<string[]>((resolve) => (release = resolve)));
    const slow = changeFieldTypeOption("ds_t", "region", "currency");
    await changeFieldTypeOption("ds_t", "region", "country");
    release(["$1"]);
    await slow;
    expect(current().fields[0]).toMatchObject({ type: "text", semantic: "country" });
  });

  it("switching only the semantic type needs no sample", async () => {
    await changeFieldTypeOption("ds_t", "region", "country");
    expect(sample).not.toHaveBeenCalled();
    expect(current().fields[0]).toMatchObject({ type: "text", semantic: "country" });
  });
});
