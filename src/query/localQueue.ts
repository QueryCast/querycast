type Job = () => Promise<unknown>;
type Slot = { job?: Job; running?: boolean };

// Send an isolated interaction straight to DuckDB. When a consumer drops an
// unfinished request, send one job at a time until the worker catches up.
let running = 0;
let waiting: Set<Slot> | undefined;

function run(slot: Slot, job: Job) {
  slot.running = true;
  running++;
  void job().finally(() => {
    running--;
    slot.running = false;
    if (running || !waiting) return;
    for (const pending of waiting) {
      waiting.delete(pending);
      const next = pending.job;
      delete pending.job;
      if (next) return run(pending, next);
    }
    waiting = undefined;
  });
}

export function createLocalQuerySlot() {
  const slot: Slot = {};
  return (job: Job) => {
    if (waiting) {
      // Replacing work in place keeps later widgets from starving during a drag.
      slot.job = job;
      waiting.add(slot);
    } else {
      run(slot, job);
    }
    return () => {
      if (slot.running) waiting ??= new Set();
      delete slot.job;
    };
  };
}
