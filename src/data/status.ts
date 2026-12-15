/** Not saved, not undoable. Kept apart from the query cache: this is "is the data there", not "what did a query return". */
import { create } from "zustand";

export type EngineState = "idle" | "booting" | "ready" | "error";
export type SourceState =
  | "none"
  /** The data source may not be in the document yet. */
  | "loading"
  | "rebuilding"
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
  /** A failed rebuild keeps state "ready" with the previous table. */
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
  engine: EngineState;
  engineStartedAt?: number;
  engineError?: string;
  sources: Record<string, SourceStatus>;
  /** Bumped after each typed-table build; previews and widgets depend on it. */
  versions: Record<string, number>;

  setEngine: (state: EngineState, error?: string) => void;
  setSource: (id: string, patch: Partial<SourceStatus> & { state: SourceState }) => void;
  removeSource: (id: string) => void;
  bumpVersion: (id: string) => void;
};

export const useDataStatus = create<DataStatusState>()((set) => ({
  engine: "idle",
  sources: {},
  versions: {},

  setEngine: (engine, engineError) =>
    set((s) => ({
      engine,
      engineError,
      engineStartedAt: engine === "booting" ? Date.now() : s.engineStartedAt,
    })),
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
      const { [id]: _b, ...versions } = s.versions;
      return { sources, versions };
    }),
  bumpVersion: (id) => set((s) => ({ versions: { ...s.versions, [id]: (s.versions[id] ?? 0) + 1 } })),
}));
