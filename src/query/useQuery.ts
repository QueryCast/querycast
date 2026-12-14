import { useEffect, useState } from "react";
import { createLocalQuerySlot } from "./localQueue";
import { hashSql, useQueryStore, type QueryEntry } from "./store";

/** Re-runs after `invalidateAll`: the entry disappears and the effect fires again via `epoch`. */
export function useQuery(sql: string | null): QueryEntry | undefined {
  const key = sql === null ? null : hashSql(sql);
  const entry = useQueryStore((s) => (key === null ? undefined : s.entries[key]));
  const epoch = useQueryStore((s) => s.epoch);
  const [enqueue] = useState(createLocalQuerySlot);
  useEffect(() => {
    if (sql !== null) return enqueue(() => useQueryStore.getState().runQuery(sql));
  }, [sql, epoch, enqueue]);
  return entry;
}
