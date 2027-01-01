import { withSource, type Viewing } from "../data/sourceRequest";
import type { DataSource } from "../document/types";
import { useUiStore } from "../ui/store";

const NO_PARAMETERS: Viewing["parameters"] = {};

/** Completes a query about the source; `null` without one. */
export function useSourceRequest(ds: DataSource | undefined, held?: Viewing["parameters"]) {
  const shareViewOnly = useUiStore((s) => s.shareViewOnly);
  const preview = useUiStore((s) => s.preview);
  const current = useUiStore((s) => (ds?.parameters?.length ? s.parameters : NO_PARAMETERS));
  if (!ds) return null;
  const viewing = { shareViewOnly, preview, parameters: held ?? current };
  return <Q extends object>(query: Q) => withSource(ds, viewing, query);
}
