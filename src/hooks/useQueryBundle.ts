import { useEffect, useState } from "react";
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

    void runChartQueryBundle(queries, async (sql) => {
      const entry = await runQuery(sql);
      if (entry.status === "ready") return entry.result;
      throw new Error(entry.error);
    }).then(
      (results) => publish({ status: "ready", results }),
      (error: unknown) => publish({ status: "error", error: error instanceof Error ? error.message : String(error) }),
    );
    return () => { active = false; };
  }, [queries, epoch, attempt]);

  const cachedOutcome: Outcome | undefined =
    cached?.status === "ready" ? { status: "ready", results: { main: cached.result } } : undefined;
  const outcome = cachedOutcome ?? (completed?.queries === queries && completed.epoch === epoch && completed.attempt === attempt
    ? completed.outcome
    : undefined);
  return { outcome, retry: () => setAttempt((previous) => previous + 1) };
}
