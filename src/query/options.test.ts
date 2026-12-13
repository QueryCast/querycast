import { describe, expect, it } from "vitest";
import { buildOptionsSearchQuery, escapeLike } from "./options";

const source = { table: "ds_1", fields: [{ id: "region", sourceName: "region", name: "Region", type: "text" as const, role: "dimension" as const }] };

describe("buildOptionsSearchQuery", () => {
  it("builds a case-insensitive contains search over the distinct values", () => {
    expect(buildOptionsSearchQuery({ fieldId: "region" }, source, "  eu ")).toBe(
      `SELECT "region" AS value, COUNT(*) AS count FROM "ds_1" WHERE CAST("region" AS VARCHAR) ILIKE '%eu%' ESCAPE '\\' GROUP BY "region" ORDER BY count DESC, value ASC NULLS LAST LIMIT 500`,
    );
  });
  it("matches wildcards and quotes literally", () => {
    expect(escapeLike("50%_off\\")).toBe("50\\%\\_off\\\\");
    expect(buildOptionsSearchQuery({ fieldId: "region" }, source, "o'brien")).toContain("'%o''brien%'");
  });
  it("rejects a bad limit", () => {
    expect(() => buildOptionsSearchQuery({ fieldId: "region" }, source, "x", -1)).toThrow();
  });
});
