import { useEffect } from "react";
import { hashSql, useQueryStore, type QueryEntry } from "./store";

/** Re-runs after `invalidateAll`: the entry disappears and the effect fires again via `epoch`. */
export function useQuery(sql: string | null): QueryEntry | undefined {
  const key = sql === null ? null : hashSql(sql);
  const entry = useQueryStore((s) => (key === null ? undefined : s.entries[key]));
  const epoch = useQueryStore((s) => s.epoch);
  useEffect(() => {
    if (sql !== null) void useQueryStore.getState().runQuery(sql);
  }, [sql, epoch]);
  return entry;
}
