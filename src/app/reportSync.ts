const SYNC_MS = 4000;
const MAX_WAIT_MS = 60_000;

type SyncDeps = {
  /** `false` when the server couldn't say. */
  sync: () => Promise<boolean>;
  page?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> | null;
};

/** Asks again and again whether the open report changed elsewhere: only while it is on screen, and less often while the server doesn't answer. */
export function startReportSync({ sync, page = typeof document === "undefined" ? null : document }: SyncDeps): { stop(): void; now(): Promise<void> } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let failures = 0;
  let stopped = false;

  const visible = () => page === null || page.visibilityState === "visible";
  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = stopped || !visible() ? null : setTimeout(() => void now(), Math.min(SYNC_MS * 2 ** failures, MAX_WAIT_MS));
  };
  const now = (): Promise<void> => {
    running ??= sync()
      .catch(() => false)
      .then((answered) => {
        failures = answered ? 0 : failures + 1;
        running = null;
        schedule();
      });
    return running;
  };
  const onVisibility = () => {
    if (visible()) void now();
    else schedule();
  };

  page?.addEventListener("visibilitychange", onVisibility);
  schedule();
  return {
    stop() {
      stopped = true;
      schedule();
      page?.removeEventListener("visibilitychange", onVisibility);
    },
    now,
  };
}
