/** One job at a time, rotating owners: each runs one job, then goes to the back if they have more. */
export type Turns = ReturnType<typeof createTurns>;

export function createTurns() {
  const queues = new Map<string, (() => void)[]>();
  let active = false;

  function next(): void {
    if (active) return;
    const first = queues.entries().next();
    if (first.done) return;
    const [owner, list] = first.value;
    const start = list.shift()!;
    if (list.length === 0) queues.delete(owner);
    start();
  }

  return {
    async run<T>(owner: string, job: () => Promise<T>): Promise<T> {
      await new Promise<void>((resolve) => {
        const list = queues.get(owner);
        const start = () => {
          active = true;
          resolve();
        };
        if (list) list.push(start);
        else queues.set(owner, [start]);
        next();
      });
      try {
        return await job();
      } finally {
        active = false;
        const more = queues.get(owner);
        if (more) {
          queues.delete(owner);
          queues.set(owner, more);
        }
        next();
      }
    },
  };
}
