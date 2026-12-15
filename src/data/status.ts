/** Not saved, not undoable. This is "is the data there", not "what did a query return". */
import { create } from "zustand";

export type SourceState =
  | "none"
  /** The data source may not be in the document yet. */
  | "loading"
  | "ready"
  | "error"
  | "needs-file";

export type LoadPhaseLabel = "uploading" | "waiting" | "reading" | "inferring" | "building";

export type SourceStatus = {
  state: SourceState;
  fileName?: string;
  phase?: LoadPhaseLabel;
  /** From 0 to 1, while uploading. */
  progress?: number;
  startedAt?: number;
  /** With state "ready", the data from before is still in use. */
  error?: string;
  warning?: string;
  /** The last copy stays in use. */
  refreshError?: string;
  snapshotError?: string;
  /** Not set when Google isn't connected: the source offers Reconnect instead. */
  bindError?: string;
  needsAuth?: boolean;
  needsGrant?: boolean;
  noAccess?: boolean;
  refreshingFields?: boolean;
  refreshFieldsResult?: { kind: "ok"; changed: number; data?: "fetched" | "reloaded" | "last-copy" } | { kind: "error"; message: string };
  refreshingSheet?: boolean;
  /** `message`: said instead of the row count. */
  refreshSheetResult?: { kind: "ok"; rowCount?: number; message?: string } | { kind: "error"; message: string };
  snapshotting?: boolean;
};

type DataStatusState = {
  sources: Record<string, SourceStatus>;

  setSource: (id: string, patch: Partial<SourceStatus> & { state: SourceState }) => void;
  removeSource: (id: string) => void;
};

export const useDataStatus = create<DataStatusState>()((set) => ({
  sources: {},

  setSource: (id, patch) =>
    set((s) => {
      const prev = s.sources[id];
      const base =
        patch.state === "loading" && prev?.state !== "loading"
          ? {
              ...(prev?.refreshingSheet ? { refreshingSheet: true } : {}),
              ...(prev?.snapshotting ? { snapshotting: true } : {}),
              // "Refresh fields" may fetch or reload the data first: it is still running.
              ...(prev?.refreshingFields ? { refreshingFields: true } : {}),
            }
          : prev;
      return { sources: { ...s.sources, [id]: { ...base, ...patch } } };
    }),
  removeSource: (id) =>
    set((s) => {
      const { [id]: _a, ...sources } = s.sources;
      return { sources };
    }),
}));
