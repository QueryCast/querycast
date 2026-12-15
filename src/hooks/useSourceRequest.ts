import { withSource, type Viewing } from "../data/sourceRequest";
import type { DataSource } from "../document/types";
import { queriesOnServer, useUiStore } from "../ui/store";

const NO_PARAMETERS: Viewing["parameters"] = {};

/** Completes a query about the source; `null` when the browser answers for the source itself, or there is none. */
export function useSourceRequest(ds: DataSource | undefined, held?: Viewing["parameters"]) {
  const onServer = useUiStore((s) => queriesOnServer(ds, s));
  const shareViewOnly = useUiStore((s) => s.shareViewOnly);
  const versionPreview = useUiStore((s) => s.versionPreview);
  const current = useUiStore((s) => (ds?.parameters?.length ? s.parameters : NO_PARAMETERS));
  if (!ds || !onServer) return null;
  const viewing = { shareViewOnly, versionPreview, parameters: held ?? current };
  return <Q extends object>(query: Q) => withSource(ds, viewing, query);
}
