import { useEffect, useRef, useState } from "react";
import { createInFlightGuard } from "../app/inFlight";

export type AsyncOutcome = { kind: "success"; message: string } | { kind: "error"; message: string };

export type RunOptions<K extends string, T> = {
  key?: K;
  exclusive?: boolean;
  successMessage?: string | ((value: T) => string | null | undefined);
  formatError?: (err: unknown) => string;
  rethrow?: boolean;
};

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function settle<T>(fn: () => Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error };
  }
}

function errorMessage(err: unknown, formatError: ((err: unknown) => string) | undefined): string {
  if (formatError) return formatError(err);
  return err instanceof Error && err.message ? err.message : String(err);
}

export function useAsyncAction<K extends string = "default">(
  options: { successMs?: number; onOutcome?: (outcome: AsyncOutcome | null) => void } = {},
) {
  const successMs = options.successMs ?? 3500;
  const guardRef = useRef(createInFlightGuard());
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [runningKey, setRunningKey] = useState<K | null>(null);
  const [outcome, setOutcomeState] = useState<AsyncOutcome | null>(null);

  // Shown by the caller, as a toast is, or kept here to be drawn in place.
  const showOutcome = options.onOutcome ?? setOutcomeState;

  const clearTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, []);

  const setOutcome = (next: AsyncOutcome | null) => {
    clearTimer();
    if (!mountedRef.current) return;
    showOutcome(next);
    if (next?.kind === "success" && successMs > 0 && !options.onOutcome) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) setOutcomeState(null);
      }, successMs);
    }
  };

  const clearOutcome = () => setOutcome(null);

  const run = <T,>(fn: () => Promise<T>, runOptions: RunOptions<K, T> = {}): Promise<T | undefined> => {
    const key = runOptions.key ?? ("default" as K);
    const guardKey = runOptions.exclusive === false ? key : "__exclusive__";
    if (guardRef.current.isRunning(guardKey)) {
      return guardRef.current.run(guardKey, async () => undefined as T | undefined);
    }
    return guardRef.current.run(guardKey, async () => {
      clearTimer();
      if (mountedRef.current) {
        setRunningKey(key);
        showOutcome(null);
      }
      const settled = await settle(async () => {
        const value = await fn();
        const { successMessage } = runOptions;
        return { value, message: typeof successMessage === "function" ? successMessage(value) : successMessage };
      });
      if (mountedRef.current) setRunningKey((cur) => (cur === key ? null : cur));
      if (!settled.ok) {
        setOutcome({ kind: "error", message: errorMessage(settled.error, runOptions.formatError) });
        if (runOptions.rethrow) throw settled.error;
        return undefined;
      }
      if (settled.value.message) setOutcome({ kind: "success", message: settled.value.message });
      return settled.value.value;
    });
  };

  return {
    running: runningKey !== null,
    runningKey,
    isRunning: (key?: K) => (key === undefined ? runningKey !== null : runningKey === key),
    outcome,
    setOutcome,
    clearOutcome,
    run,
  };
}
