/** One job at a time, the owner served least recently first, so someone with many jobs waiting delays others by one. */
export type Turns = ReturnType<typeof createTurns>;

export function createTurns() {
  const waiting: { owner: string; start: () => void }[] = [];
  const served = new Map<string, number>();
  let count = 0;
  let active: Promise<void> | null = null;

  function next(): void {
    if (active) return;
    if (waiting.length === 0) return served.clear();
    let pick = 0;
    waiting.forEach((item, i) => {
      if ((served.get(item.owner) ?? 0) < (served.get(waiting[pick]!.owner) ?? 0)) pick = i;
    });
    const [item] = waiting.splice(pick, 1);
    served.set(item!.owner, ++count);
    item!.start();
  }

  return {
    async run<T>(owner: string, job: () => Promise<T>): Promise<T> {
      const done = Promise.withResolvers<void>();
      await new Promise<void>((resolve) => {
        waiting.push({
          owner,
          start: () => {
            active = done.promise;
            resolve();
          },
        });
        next();
      });
      try {
        return await job();
      } finally {
        active = null;
        done.resolve();
        next();
      }
    },

    /** Resolves once no job is running or waiting. */
    async idle(): Promise<void> {
      while (active) await active;
    },
  };
}
