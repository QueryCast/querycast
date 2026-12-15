import { describe, expect, it } from "vitest";
import { CONNECTORS, featuredConnectors, searchConnectors, type ConnectorEnv } from "./registry";

const ids = (list: readonly { id: string }[]) => list.map((c) => c.id);
const plainServer: ConnectorEnv = { googleConnect: false, postgres: false };
const fullServer: ConnectorEnv = { googleConnect: true, postgres: true };

describe("connector registry", () => {
  it("finds the one Files connector by any format or extension", () => {
    for (const word of ["excel", "xlsx", "parquet", "ndjson", "tsv", "csv"]) expect(ids(searchConnectors(CONNECTORS, word))).toEqual(["files"]);
  });

  it("features only connectors this server can add", () => {
    expect(ids(featuredConnectors(CONNECTORS, plainServer))).toEqual(["files", "google-sheets", "sample"]);
    expect(ids(featuredConnectors(CONNECTORS, fullServer))).toEqual(["files", "google-sheets", "postgres"]);
  });

  it("says why a live source can't be added", () => {
    const reason = (id: string, env: ConnectorEnv) => CONNECTORS.find((c) => c.id === id)!.unavailable(env);
    expect(reason("bigquery", plainServer)).toMatch(/not set up/i);
    expect(reason("postgres", { ...fullServer, postgres: false })).toMatch(/not set up/i);
    expect(reason("bigquery", fullServer)).toBeNull();
  });
});
