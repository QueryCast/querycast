import { isLiveSource, type DataSource, type Field } from "../document/types";
import {
  liveQuerySchemaSignature,
  projectFieldsForQuery,
  projectParametersForQuery,
  resolveSourceParameters,
  type LiveRequestBase,
} from "../query/liveProtocol";
import { isBaseColumn } from "../query/sql";
import { sendsDraftQueries, type useUiStore } from "../ui/store";

export type Viewing = Pick<ReturnType<typeof useUiStore.getState>, "shareViewOnly" | "preview" | "parameters">;

type SourcePart = Pick<LiveRequestBase, "dataSourceId" | "sourceRevision" | "parameters" | "fields" | "sourceParameters" | "snapshot" | "versionId">;

/** Its id as JSON holds it, alone and inside a formula, which doubles "]". */
const namesOf = ({ id }: Field) => [id, id.replaceAll("]", "]]")].map((name) => JSON.stringify(name).slice(1, -1));

/**
 * Drops fields a query doesn't use. Local sources still keep every raw column so DuckDB shares one typed table per
 * source; live sources keep only referenced fields (plus the default date field fallback) so wide schemas stay small on the wire,
 * and columns named like a result's own (`d0`, `m0`), which some engines would sort by instead.
 */
function usedSource(ds: DataSource, query: Record<string, unknown>): DataSource {
  let text = JSON.stringify(query);
  const pruneRaw = isLiveSource(ds) && Object.keys(query).length > 0;
  const fields = new Set<Field>(ds.fields.filter((field) => field.formula === undefined && (!pruneRaw || isBaseColumn(field.id))));
  if (pruneRaw) {
    const firstDate = ds.fields.find((field) => field.type === "date");
    if (firstDate) {
      fields.add(firstDate);
      if (firstDate.formula !== undefined) text += JSON.stringify(firstDate.formula);
    }
  }
  for (let added = true; added; ) {
    added = false;
    for (const field of ds.fields) {
      if (fields.has(field) || !namesOf(field).some((name) => text.includes(name))) continue;
      fields.add(field);
      if (field.formula !== undefined) text += JSON.stringify(field.formula);
      added = true;
    }
  }
  if (pruneRaw && fields.size === 0 && ds.fields.length > 0) {
    fields.add(ds.fields.find((field) => field.formula === undefined) ?? ds.fields[0]!);
  }
  return { ...ds, fields: ds.fields.filter((field) => fields.has(field)) };
}

/** The document a source is read through: the open report, or the saved data a previewed proposal would add to it. */
export const readThrough = (preview: Viewing["preview"], dataSourceId: string, reportId: string): string =>
  (preview?.kind === "proposal" && preview.sources[dataSourceId]) || reportId;

/** Adds an editor's unsaved fields, parameters and data to a query; the server ignores them from a viewer. */
export function withSource<Q extends object>(whole: DataSource, viewing: Viewing, query: Q): Q & SourcePart {
  const ds = usedSource(whole, query as Record<string, unknown>);
  const parameters = resolveSourceParameters(ds, viewing.parameters);
  const base = { ...query, dataSourceId: ds.id, sourceRevision: liveQuerySchemaSignature(ds), ...(parameters && { parameters }) };
  if (!sendsDraftQueries(viewing)) return base;
  const sourceParameters = projectParametersForQuery(ds.parameters);
  return {
    ...base,
    fields: projectFieldsForQuery(ds.fields),
    ...(sourceParameters && { sourceParameters }),
    ...(!isLiveSource(ds) && ds.snapshot && { snapshot: ds.snapshot.hash }),
    ...(viewing.preview && viewing.preview.kind !== "proposal" && { versionId: viewing.preview.id }),
  };
}
