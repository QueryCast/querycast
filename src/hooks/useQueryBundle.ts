import { useEffect, useState } from "react";
import { createLocalQuerySlot } from "../query/localQueue";
import type { QueryResult } from "../query/result";
import { hashSql, useQueryStore } from "../query/store";
import { runChartQueryBundle, type ChartQueryBundle } from "../query/widgetQueryBundle";

type Outcome =
  | { status: "ready"; results: ChartQueryBundle<QueryResult> }
  | { status: "error"; error: string };

export function useQueryBundle(queries: ChartQueryBundle<string> | null) {
  // Preserve the immediate cache hit for existing single-query charts.
  const key = queries
    && queries.comparison === undefined
    && queries.totals === undefined
    && queries.rowCount === undefined
    && queries.sparkline === undefined
    && queries.sparklineComparison === undefined
    ? hashSql(queries.main)
    : null;
  const cached = useQueryStore((s) => key === null ? undefined : s.entries[key]);
  const epoch = useQueryStore((s) => s.epoch);
  const [enqueue] = useState(createLocalQuerySlot);
  const [attempt, setAttempt] = useState(0);
  const [completed, setCompleted] = useState<{
    queries: ChartQueryBundle<string>;
    epoch: number;
    attempt: number;
    outcome: Outcome;
  }>();

  useEffect(() => {
    if (queries === null) return;
    let active = true;
    const { runQuery } = useQueryStore.getState();
    function publish(outcome: Outcome) {
      if (active && queries !== null) setCompleted({ queries, epoch, attempt, outcome });
    }

    const submitted: Promise<unknown>[] = [];
    const run = () => runChartQueryBundle(queries, async (sql) => {
      const pending = runQuery(sql);
      submitted.push(pending);
      const entry = await pending;
      if (entry.status === "ready") return entry.result;
      throw new Error(entry.error);
    }).then(
      (results) => publish({ status: "ready", results }),
      async (error: unknown) => {
        publish({ status: "error", error: error instanceof Error ? error.message : String(error) });
        // Promise.all fails fast, but companion queries still occupy the worker.
        await Promise.allSettled(submitted);
      },
    );
    const cancel = enqueue(run);
    return () => {
      active = false;
      cancel();
    };
  }, [queries, epoch, attempt, enqueue]);

  const cachedOutcome: Outcome | undefined =
    cached?.status === "ready" ? { status: "ready", results: { main: cached.result } } : undefined;
  const outcome = cachedOutcome ?? (completed?.queries === queries && completed.epoch === epoch && completed.attempt === attempt
    ? completed.outcome
    : undefined);
  return { outcome, retry: () => setAttempt((previous) => previous + 1) };
}
