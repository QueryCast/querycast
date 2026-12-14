import { expect, it, vi } from "vitest";
import { createLocalQuerySlot } from "./localQueue";

it("replaces pending input in place and skips unmounted widgets", async () => {
  const chart = createLocalQuerySlot();
  const card = createLocalQuerySlot();
  const removed = createLocalQuerySlot();
  const started: string[] = [];
  const run = (name: string) => async () => { started.push(name); };

  const cancelChart = chart(run("running"));
  const cancelCard = card(run("next"));
  cancelChart();
  cancelCard();
  const obsolete = card(run("old"));
  removed(run("unmounted"))();
  chart(run("chart"));
  obsolete();
  card(run("latest"));

  expect(started).toEqual(["running", "next"]);
  await vi.waitFor(() => expect(started).toEqual(["running", "next", "latest", "chart"]));
});
