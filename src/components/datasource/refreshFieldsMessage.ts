import type { SourceStatus } from "../../data/status";

type RefreshFieldsOk = Extract<NonNullable<SourceStatus["refreshFieldsResult"]>, { kind: "ok" }>;

export function refreshFieldsMessage(result: RefreshFieldsOk): string {
  const changed = result.changed === 0 ? "Fields up to date" : result.changed === 1 ? "1 field changed" : `${result.changed} fields changed`;
  if (result.data === "fetched") return `${changed} · sheet fetched`;
  if (result.data === "reloaded") return `${changed} · data reloaded`;
  if (result.data === "last-copy") return `${changed} · from the last copy (couldn't fetch the sheet)`;
  return changed;
}
