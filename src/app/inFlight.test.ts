import { describe, expect, it, vi } from "vitest";
import { createInFlightGuard } from "./inFlight";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createInFlightGuard", () => {
  it("deduplicates concurrent calls for the same key and shares the in-flight promise", async () => {
    const guard = createInFlightGuard();
    const d = deferred<string>();
    const job = vi.fn(() => d.promise);

    const first = guard.run("ds_1", job);
    const second = guard.run("ds_1", job);
    const third = guard.run("ds_1", job);

    expect(job).toHaveBeenCalledTimes(1);
    expect(guard.isRunning("ds_1")).toBe(true);
    expect(second).toBe(first);
    expect(third).toBe(first);

    d.resolve("done");
    expect(await Promise.all([first, second, third])).toEqual(["done", "done", "done"]);
    expect(guard.isRunning("ds_1")).toBe(false);
  });

  it("allows different keys to run concurrently", async () => {
    const guard = createInFlightGuard();
    const d1 = deferred<number>();
    const d2 = deferred<number>();
    const job1 = vi.fn(() => d1.promise);
    const job2 = vi.fn(() => d2.promise);

    const p1 = guard.run("a", job1);
    const p2 = guard.run("b", job2);

    expect(job1).toHaveBeenCalledTimes(1);
    expect(job2).toHaveBeenCalledTimes(1);
    expect(guard.isRunning("a")).toBe(true);
    expect(guard.isRunning("b")).toBe(true);

    d1.resolve(1);
    expect(await p1).toBe(1);
    expect(guard.isRunning("a")).toBe(false);
    expect(guard.isRunning("b")).toBe(true);

    d2.resolve(2);
    expect(await p2).toBe(2);
    expect(guard.isRunning("b")).toBe(false);
  });

  it("releases the key after completion or failure so a later call can run again", async () => {
    const guard = createInFlightGuard();
    const failing = vi.fn(async () => {
      throw new Error("boom");
    });

    await expect(guard.run("k", failing)).rejects.toThrow("boom");
    expect(guard.isRunning("k")).toBe(false);

    const succeeding = vi.fn(async () => "ok");
    expect(await guard.run("k", succeeding)).toBe("ok");
    expect(succeeding).toHaveBeenCalledTimes(1);
  });

  it("handles synchronous throws without leaving the key stuck", async () => {
    const guard = createInFlightGuard();
    await expect(
      guard.run("k", () => {
        throw new Error("sync");
      }),
    ).rejects.toThrow("sync");
    expect(guard.isRunning("k")).toBe(false);
  });
});
