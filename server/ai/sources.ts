/**
 * Saved data a tool brings into a report: only what the person it acts for could add themselves. It is read through the
 * saved source until the report is saved with it.
 */
import type { ReportEdit } from "../../src/document/reportEdits";
import type { DataSource, Report } from "../../src/document/types";

export type OpenedReport = { reportId: string; workspaceId: string; json: string; report: Report };

export type AddedSource = { source: DataSource; saved: OpenedReport };

type AddSource = Extract<ReportEdit, { op: "add_source" }>;

export const isAddSource = (edit: ReportEdit): edit is AddSource => edit.op === "add_source";

/**
 * The id a tool gives a new source is only a name for it within the request, so the real one takes its place wherever the
 * later changes say which source they mean.
 */
export function withRealSourceIds(edits: readonly ReportEdit[], realIds: ReadonlyMap<string, string>): ReportEdit[] {
  const walk = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") return key === "dataSourceId" || key === "sourceId" ? (realIds.get(value) ?? value) : value;
    if (Array.isArray(value)) return value.map((item) => walk(item));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, walk(item, name)]));
  };
  return edits.map((edit) => (edit.op === "add_source" ? edit : (walk(edit) as ReportEdit)));
}
