import type { QueryResult } from "../../src/query/result";
import type { LiveStart } from "./service";

/** A statement that answers within this is returned at once; a slower one becomes a job the browser polls. */
const START_WAIT_MS = 5_000;

/** For an engine that runs a statement in this process, so polling only looks at whether it has settled. */
export async function startWithin(running: { result: Promise<QueryResult>; cancel(): void }, signal?: AbortSignal): Promise<LiveStart> {
  if (signal?.aborted) running.cancel();
  const stop = () => running.cancel();
  signal?.addEventListener("abort", stop, { once: true });
  let outcome: { ok: true; result: QueryResult } | { ok: false; error: unknown } | undefined;
  const settled = running.result.then(
    (result) => {
      outcome = { ok: true, result };
    },
    (error: unknown) => {
      outcome = { ok: false, error };
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, START_WAIT_MS);
  });
  await Promise.race([settled, wait]).finally(() => {
    clearTimeout(timer);
    // From here on it is a job, which others may share and which is cancelled by its id.
    signal?.removeEventListener("abort", stop);
  });
  const ready = () => {
    if (!outcome) return null;
    if (!outcome.ok) throw outcome.error;
    return { status: "ready" as const, result: outcome.result, bytesProcessed: null };
  };
  return (
    ready() ?? {
      status: "pending",
      handle: {
        async poll() {
          return ready() ?? { status: "pending" };
        },
        async cancel() {
          running.cancel();
        },
      },
    }
  );
}
