/**
 * How much the databases people connected may send. A hostile server can ignore the row cap in its query, so each
 * connection counts what arrives: one past its own limit is closed, and past the limit for all of them together, the
 * one that has sent the most.
 */
const MB = 1024 * 1024;
const MAX_RESULT_BYTES = 32 * MB;
const MAX_RECEIVING_BYTES = 256 * MB;

/** `too_large`: it passed its own limit. `busy`: it was the largest when all of them passed theirs. */
export type OverBudget = "too_large" | "busy";

export type Receiver = {
  /** Bytes that arrived, or their cost in memory. Ignored once `end` has been called. */
  receive(bytes: number): void;
  /** Before and after each statement, so one result's bytes don't count towards the next. */
  reset(): void;
  end(): void;
};

type Open = { sent: number; close: (reason: OverBudget) => void };
const open = new Set<Open>();
let total = 0;

/** `close` must drop the connection. It is called once, after which nothing more counts. */
export function createReceiver(close: (reason: OverBudget) => void): Receiver {
  const self: Open = { sent: 0, close };
  open.add(self);
  return {
    receive(bytes) {
      if (!open.has(self)) return;
      self.sent += bytes;
      total += bytes;
      if (self.sent > MAX_RESULT_BYTES) return stop(self, "too_large");
      if (total <= MAX_RECEIVING_BYTES) return;
      let largest = self;
      for (const receiver of open) if (receiver.sent > largest.sent) largest = receiver;
      stop(largest, "busy");
    },
    reset() {
      total -= self.sent;
      self.sent = 0;
    },
    end: () => forget(self),
  };
}

function forget(receiver: Open): void {
  if (!open.delete(receiver)) return;
  total -= receiver.sent;
  receiver.sent = 0;
}

function stop(receiver: Open, reason: OverBudget): void {
  forget(receiver);
  receiver.close(reason);
}
