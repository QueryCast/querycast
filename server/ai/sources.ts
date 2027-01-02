/**
 * Saved data a tool brings into a report: only what the person it acts for could add themselves. It is read through the
 * saved source until the report is saved with it.
 */
import { withParameterIds } from "../../src/document/changes";
import type { ReportEdit } from "../../src/document/reportEdits";
import type { DataSource, Report } from "../../src/document/types";

export type OpenedReport = { reportId: string; workspaceId: string; json: string; report: Report };

export type AddedSource = { source: DataSource; saved: OpenedReport };

type AddSource = Extract<ReportEdit, { op: "add_source" }>;

export const isAddSource = (edit: ReportEdit): edit is AddSource => edit.op === "add_source";

/** `parameterIds`: the ones the report already used for something else, and what they are called in it. */
export type RealIds = { id: string; parameterIds: ReadonlyMap<string, string> };

export const realIdsOf = (from: DataSource, added: DataSource): RealIds => ({
  id: added.id,
  parameterIds: new Map((from.parameters ?? []).map((parameter, i) => [parameter.id, added.parameters![i]!.id])),
});

/**
 * The id a tool gives a new source is only a name for it within the request, so the real one takes its place wherever the
 * later changes say which source they mean. So do its parameters' ids.
 */
export function withRealSourceIds(edits: readonly ReportEdit[], realIds: ReadonlyMap<string, RealIds>): ReportEdit[] {
  const walk = (value: unknown, key?: string, parameterIds?: RealIds["parameterIds"]): unknown => {
    if (typeof value === "string") {
      if (key === "dataSourceId" || key === "sourceId") return realIds.get(value)?.id ?? value;
      if (key === "parameterId") return parameterIds?.get(value) ?? value;
      return key === "formula" && parameterIds ? withParameterIds(value, parameterIds) : value;
    }
    if (Array.isArray(value)) return value.map((item) => walk(item, undefined, parameterIds));
    if (typeof value !== "object" || value === null) return value;
    const { dataSourceId, sourceId } = value as { dataSourceId?: unknown; sourceId?: unknown };
    const within = realIds.get(String(dataSourceId ?? sourceId))?.parameterIds ?? parameterIds;
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, walk(item, key === "parameter" && name === "id" ? "parameterId" : name, within)]));
  };
  return edits.map((edit) => (edit.op === "add_source" ? edit : (walk(edit) as ReportEdit)));
}
