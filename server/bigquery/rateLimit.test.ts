import { describe, expect, it } from "vitest";
import { createBigQueryRateLimiter, defaultViewLinkMaxInFlight } from "./rateLimit";

describe("BigQuery cache-miss rate limiter", () => {
  it("frees a viewer's in-flight share early with releaseViewer, keeping the binding's slot until release", () => {
    const limiter = createBigQueryRateLimiter({ viewLinkMaxInFlight: 1 });
    const first = limiter.acquire({ bindingKey: "r1:ds", viewLinkKey: "link-1" });
    if (!first.ok) throw new Error("expected a slot");
    expect(limiter.acquire({ bindingKey: "r1:ds", viewLinkKey: "link-1" })).toMatchObject({ ok: false, scope: "in_flight" });

    first.releaseViewer();
    first.releaseViewer();
    expect(limiter.inFlightCount("r1:ds", "link-1")).toBe(0);
    expect(limiter.inFlightCount("r1:ds")).toBe(1);
    const second = limiter.acquire({ bindingKey: "r1:ds", viewLinkKey: "link-1" });
    expect(second.ok).toBe(true);

    // The full release frees the binding's slot without taking the viewer's count below zero.
    first.release();
    expect(limiter.inFlightCount("r1:ds")).toBe(1);
    expect(limiter.inFlightCount("r1:ds", "link-1")).toBe(1);
    if (second.ok) second.release();
    expect(limiter.inFlightCount("r1:ds")).toBe(0);
    expect(limiter.inFlightCount("r1:ds", "link-1")).toBe(0);
  });

  it("enforces default per-viewer limits (120/min and 600/h) and recovers as windows slide", () => {
    let nowMs = 1_000_000;
    const limiter = createBigQueryRateLimiter(undefined, () => nowMs);

    for (let i = 0; i < 120; i++) {
      const slot = limiter.acquire({ bindingKey: `r1:ds_${i % 2}`, viewLinkKey: "link-1" });
      expect(slot.ok).toBe(true);
      if (slot.ok) slot.release();
    }
    const blockedMin = limiter.acquire({ bindingKey: "r1:ds_9", viewLinkKey: "link-1" });
    expect(blockedMin).toMatchObject({ ok: false, scope: "view_link" });
    if (blockedMin.ok) throw new Error("expected rate limit rejection");
    expect(blockedMin.retryAfterSeconds).toBeGreaterThan(0);

    // Four more minutes of 120 (on fresh bindings so their own limits don't interfere): 600 in the hour.
    for (let wave = 0; wave < 4; wave++) {
      nowMs += 61_000;
      for (let i = 0; i < 120; i++) {
        const slot = limiter.acquire({ bindingKey: `r1:ds_w${wave}_${i % 2}`, viewLinkKey: "link-1" });
        expect(slot.ok).toBe(true);
        if (slot.ok) slot.release();
      }
    }
    nowMs += 61_000;
    expect(limiter.acquire({ bindingKey: "r1:ds_extra", viewLinkKey: "link-1" })).toMatchObject({ ok: false, scope: "view_link" });

    nowMs += 3_600_000;
    const recovered = limiter.acquire({ bindingKey: "r1:ds_extra", viewLinkKey: "link-1" });
    expect(recovered.ok).toBe(true);
  });

  it("enforces default binding limits (240/min, 2000/h, and 16 in flight) with idempotent slot release", () => {
    let nowMs = 5_000_000;
    const limiter = createBigQueryRateLimiter(undefined, () => nowMs);

    const releases: (() => void)[] = [];
    for (let i = 0; i < 16; i++) {
      const slot = limiter.acquire({ bindingKey: "r1:ds1" });
      expect(slot.ok).toBe(true);
      if (slot.ok) releases.push(slot.release);
    }
    expect(limiter.inFlightCount("r1:ds1")).toBe(16);
    expect(limiter.acquire({ bindingKey: "r1:ds1", viewLinkKey: "link-a" })).toMatchObject({ ok: false, scope: "in_flight" });

    releases[0]!();
    releases[0]!();
    expect(limiter.inFlightCount("r1:ds1")).toBe(15);
    for (let i = 1; i < releases.length; i++) releases[i]!();
    expect(limiter.inFlightCount("r1:ds1")).toBe(0);

    for (let i = 0; i < 224; i++) {
      const slot = limiter.acquire({ bindingKey: "r1:ds1" });
      expect(slot.ok).toBe(true);
      if (slot.ok) slot.release();
    }
    expect(limiter.acquire({ bindingKey: "r1:ds1" })).toMatchObject({ ok: false, scope: "binding" });

    for (let wave = 0; wave < 8; wave++) {
      nowMs += 61_000;
      const count = wave < 7 ? 240 : 80;
      for (let i = 0; i < count; i++) {
        const slot = limiter.acquire({ bindingKey: "r1:ds1" });
        expect(slot.ok).toBe(true);
        if (slot.ok) slot.release();
      }
    }
    nowMs += 61_000;
    expect(limiter.acquire({ bindingKey: "r1:ds1" })).toMatchObject({ ok: false, scope: "binding" });
  });

  it("caps one viewer at half the binding's in-flight slots by default, leaving the rest for everyone else", () => {
    expect(defaultViewLinkMaxInFlight(16)).toBe(8);
    expect(defaultViewLinkMaxInFlight(1)).toBe(1);
    const limiter = createBigQueryRateLimiter();
    for (let i = 0; i < 8; i++) expect(limiter.acquire({ bindingKey: "r1:ds1", viewLinkKey: "link-a" }).ok).toBe(true);
    expect(limiter.acquire({ bindingKey: "r1:ds1", viewLinkKey: "link-a" })).toMatchObject({ ok: false, scope: "in_flight" });
    expect(limiter.inFlightCount("r1:ds1", "link-a")).toBe(8);
    expect(limiter.acquire({ bindingKey: "r1:ds1", viewLinkKey: "link-b" }).ok).toBe(true);
    expect(limiter.acquire({ bindingKey: "r1:ds1" }).ok).toBe(true);
    expect(limiter.acquire({ bindingKey: "r1:ds2", viewLinkKey: "link-a" }).ok).toBe(true);

    const configured = createBigQueryRateLimiter({ viewLinkMaxInFlight: 2 });
    expect(configured.acquire({ bindingKey: "b", viewLinkKey: "v" }).ok).toBe(true);
    expect(configured.acquire({ bindingKey: "b", viewLinkKey: "v" }).ok).toBe(true);
    expect(configured.acquire({ bindingKey: "b", viewLinkKey: "v" }).ok).toBe(false);
  });

  it("queues an in-flight refusal until a slot frees, in arrival order, and gives up after the wait", async () => {
    const limiter = createBigQueryRateLimiter({ bindingMaxInFlight: 1 });
    const first = limiter.acquire({ bindingKey: "b" });
    if (!first.ok) throw new Error("expected a slot");

    const order: string[] = [];
    const second = limiter.acquireWaiting({ bindingKey: "b" }, 5_000).then((r) => (order.push("second"), r));
    const third = limiter.acquireWaiting({ bindingKey: "b" }, 5_000).then((r) => (order.push("third"), r));
    await Promise.resolve();
    expect(order).toEqual([]);

    first.release();
    const secondResult = await second;
    expect(secondResult.ok).toBe(true);
    expect(order).toEqual(["second"]);
    expect(limiter.inFlightCount("b")).toBe(1);
    if (secondResult.ok) secondResult.release();
    expect((await third).ok).toBe(true);
    expect(order).toEqual(["second", "third"]);

    // Nobody releases: the waiter is refused once its wait runs out.
    const timedOut = await limiter.acquireWaiting({ bindingKey: "b" }, 20);
    expect(timedOut).toMatchObject({ ok: false, scope: "in_flight" });

    // A window refusal never waits.
    const windowed = createBigQueryRateLimiter({ bindingPerMin: 1 });
    const only = windowed.acquire({ bindingKey: "w" });
    if (only.ok) only.release();
    const started = Date.now();
    expect(await windowed.acquireWaiting({ bindingKey: "w" }, 5_000)).toMatchObject({ ok: false, scope: "binding" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("never queues a viewer who is over budget, and gives one viewer at most twice its in-flight cap in queue places", async () => {
    const limiter = createBigQueryRateLimiter({ bindingMaxInFlight: 2, viewLinkMaxInFlight: 1, viewLinkPerMin: 3 });
    const held = limiter.acquire({ bindingKey: "b", viewLinkKey: "other" });
    const held2 = limiter.acquire({ bindingKey: "b" });
    expect(held.ok && held2.ok).toBe(true);

    // The binding is full: viewer "v" may queue twice (2 × its cap of 1); a third place is refused at once.
    const q1 = limiter.acquireWaiting({ bindingKey: "b", viewLinkKey: "v" }, 5_000);
    const q2 = limiter.acquireWaiting({ bindingKey: "b", viewLinkKey: "v" }, 5_000);
    expect(await limiter.acquireWaiting({ bindingKey: "b", viewLinkKey: "v" }, 5_000)).toMatchObject({ ok: false, scope: "in_flight" });

    // Over its per-minute window, a viewer is refused outright rather than queued, even with every slot busy.
    const spent = createBigQueryRateLimiter({ bindingMaxInFlight: 1, viewLinkPerMin: 1 });
    const first = spent.acquire({ bindingKey: "s", viewLinkKey: "v" });
    expect(first.ok).toBe(true);
    const started = Date.now();
    expect(await spent.acquireWaiting({ bindingKey: "s", viewLinkKey: "v" }, 5_000)).toMatchObject({ ok: false, scope: "view_link" });
    expect(Date.now() - started).toBeLessThan(1_000);

    if (held.ok) held.release();
    const r1 = await q1;
    expect(r1.ok).toBe(true);
    if (r1.ok) r1.release();
    expect((await q2).ok).toBe(true);
  });
});
