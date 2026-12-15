import { isLiveSource, type DataSource } from "../document/types";
import type { Cardinality } from "../widgets/defaults";
import { fetchCardinalities } from "./sourceQueries";

const MAX_FIELDS = 16;

/** Never rejects. A live source would pay for a full-table scan, so it has none. */
export async function fieldCardinalities(ds: DataSource): Promise<Cardinality> {
  if (isLiveSource(ds)) return {};
  const categories = ds.fields.filter((f) => f.type === "text" || f.type === "boolean").slice(0, MAX_FIELDS);
  return categories.length ? fetchCardinalities(ds, categories.map((f) => f.id)).catch(() => ({})) : {};
}
