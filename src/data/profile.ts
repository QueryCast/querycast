import { isLiveSource, type DataSource } from "../document/types";
import type { Cardinality } from "../widgets/defaults";
import { query } from "./duckdb";
import { useDataStatus } from "./status";
import { fetchCardinalities } from "./sourceQueries";
import { queriesOnServer, useUiStore } from "../ui/store";
import { quoteIdent, tableFor } from "./tables";

const cache = new Map<string, Promise<Cardinality>>();
const MAX_FIELDS = 16;

/** Never rejects. */
export function fieldCardinalities(ds: DataSource): Promise<Cardinality> {
  // Live sources (BigQuery) have no local DuckDB table and would pay for a full-table scan.
  if (isLiveSource(ds)) return Promise.resolve({} as Cardinality);
  const categories = ds.fields.filter((f) => f.type === "text" || f.type === "boolean").slice(0, MAX_FIELDS);
  if (queriesOnServer(ds, useUiStore.getState())) {
    return categories.length ? fetchCardinalities(ds, categories.map((f) => f.id)).catch(() => ({})) : Promise.resolve({});
  }
  const version = useDataStatus.getState().versions[ds.id] ?? 0;
  const key = `${ds.id}:${version}:${ds.fields.length}`;
  let p = cache.get(key);
  if (!p) {
    const cats = categories;
    p = cats.length
      ? query(
          `SELECT ${cats.map((f, i) => `approx_count_distinct(${quoteIdent(f.id)}) AS c${i}`).join(", ")} FROM ${quoteIdent(tableFor(ds.id))}`,
        )
          .then((res) => Object.fromEntries(cats.map((f, i) => [f.id, Number(res.rows[0]?.[i] ?? 0)])) as Cardinality)
          .catch(() => ({}) as Cardinality)
      : Promise.resolve({} as Cardinality);
    cache.set(key, p);
  }
  return p;
}
