import { expect, it, vi } from "vitest";
import { createLocalQuerySlot } from "./localQueue";

it("replaces pending input in place and skips unmounted widgets", async () => {
  const chart = createLocalQuerySlot();
  const card = createLocalQuerySlot();
  const removed = createLocalQuerySlot();
  const started: string[] = [];
  const run = (name: string) => async () => { started.push(name); };

  const cancelChart = chart(run("running"));
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const cancelCard = card(() => pending);
  cancelChart();
  cancelCard();
  const obsolete = card(run("old"));
  removed(run("unmounted"))();
  chart(run("chart"));
  obsolete();
  card(run("latest"));

  await Promise.resolve();
  expect(started).toEqual(["running"]);
  finish();
  await vi.waitFor(() => expect(started).toEqual(["running", "latest", "chart"]));

  chart(run("idle"));
  card(run("direct"));
  expect(started.slice(-2)).toEqual(["idle", "direct"]);
});
