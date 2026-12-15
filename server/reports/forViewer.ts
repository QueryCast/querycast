import type { Report } from "../../src/document/types";

/** Anyone with a public sheet's id can read all of it, so someone who can't edit is never told which sheet a report uses. */
export function forViewer<T extends { report: Report }>(stored: T): T {
  const dataSources = stored.report.dataSources.map(({ sheet: _hidden, ...ds }) => ds);
  return { ...stored, report: { ...stored.report, dataSources } };
}
