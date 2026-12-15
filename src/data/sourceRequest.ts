import { isLiveSource, type DataSource, type Field } from "../document/types";
import {
  liveQuerySchemaSignature,
  projectFieldsForQuery,
  projectParametersForQuery,
  resolveSourceParameters,
  type LiveRequestBase,
} from "../query/liveProtocol";
import { sendsDraftQueries, type useUiStore } from "../ui/store";

export type Viewing = Pick<ReturnType<typeof useUiStore.getState>, "shareViewOnly" | "versionPreview" | "parameters">;

type SourcePart = Pick<LiveRequestBase, "dataSourceId" | "sourceRevision" | "parameters" | "fields" | "sourceParameters" | "snapshot" | "versionId">;

/** Its id as JSON holds it, alone and inside a formula, which doubles "]". */
const namesOf = ({ id }: Field) => [id, id.replaceAll("]", "]]")].map((name) => JSON.stringify(name).slice(1, -1));

/** Without the calculated fields a query doesn't use, so editing a formula only asks again for the charts that show it. */
function usedSource(ds: DataSource, query: unknown): DataSource {
  let text = JSON.stringify(query);
  const fields = new Set(ds.fields.filter((field) => field.formula === undefined));
  for (let added = true; added; ) {
    added = false;
    for (const field of ds.fields) {
      if (fields.has(field) || !namesOf(field).some((name) => text.includes(name))) continue;
      fields.add(field);
      text += JSON.stringify(field.formula);
      added = true;
    }
  }
  return { ...ds, fields: ds.fields.filter((field) => fields.has(field)) };
}

/** Adds an editor's unsaved fields, parameters and data to a query; the server ignores them from a viewer. */
export function withSource<Q extends object>(whole: DataSource, viewing: Viewing, query: Q): Q & SourcePart {
  const ds = usedSource(whole, query);
  const parameters = resolveSourceParameters(ds, viewing.parameters);
  const base = { ...query, dataSourceId: ds.id, sourceRevision: liveQuerySchemaSignature(ds), ...(parameters && { parameters }) };
  if (!sendsDraftQueries(viewing)) return base;
  const sourceParameters = projectParametersForQuery(ds.parameters);
  return {
    ...base,
    fields: projectFieldsForQuery(ds.fields),
    ...(sourceParameters && { sourceParameters }),
    ...(!isLiveSource(ds) && ds.snapshot && { snapshot: ds.snapshot.hash }),
    ...(viewing.versionPreview && { versionId: viewing.versionPreview.id }),
  };
}
