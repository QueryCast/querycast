#!/usr/bin/env node
// Usage: node scripts/perf-1m.mjs [--csv path] [--rows 1000000] [--runs 5] [--delay 0] [--mbps 100] [--url url] [--json out.json]
// Uploads a generated file to a server with throwaway data, then times edits and filters on a page of eight widgets until
// every result is in. `--delay` adds that many ms to each round trip. `--url` measures a running server, whose app must be
// built with VITE_PERF_HANDLE=1.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const rows = Number(flag("rows", "1000000"));
const runs = Number(flag("runs", "5"));
const delay = Number(flag("delay", "0"));
const bytesPerSecond = (Number(flag("mbps", "100")) * 1e6) / 8;
const csv = resolve(flag("csv", join(tmpdir(), `querycast-perf-${rows}.csv`)));
let url = flag("url", undefined);

function run(command, commandArgs, env = {}) {
  const { status } = spawnSync(command, commandArgs, { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, ...env } });
  if (status !== 0) process.exit(1);
}

if (!existsSync(csv)) {
  console.error(`generating ${csv}`);
  run("node", ["scripts/gen-csv.mjs", csv, "--rows", String(rows), "--numbers", "plain", "--end", "2024-12-30"]);
}

let server;
let dataDir;
if (!url) {
  const port = process.env.PERF_PORT ?? "5719";
  url = `http://localhost:${port}`;
  console.error("building");
  run("bunx", ["vite", "build"], { VITE_PERF_HANDLE: "1" });
  dataDir = mkdtempSync(join(tmpdir(), "querycast-perf-"));
  server = spawn("bun", ["server/main.ts", "--port", port, "--data-dir", dataDir], { stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; ; i++) {
    if (server.exitCode !== null || i > 100) throw new Error("server did not start");
    if (await fetch(`${url}/healthz`).then((res) => res.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
}

// Chromium's own latency setting is the least a response may take, so it would hide the server's time.
let proxy;
if (delay > 0) {
  const target = new URL(url);
  if (target.protocol !== "http:") throw new Error("--delay needs an http:// --url");
  proxy = createServer((client) => {
    const upstream = connect(Number(target.port || 80), target.hostname);
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      from.setNoDelay(true);
      from.on("data", (bytes) => setTimeout(() => to.writable && to.write(bytes), delay / 2));
      from.on("end", () => setTimeout(() => to.end(), delay / 2));
      from.on("error", () => to.destroy());
    }
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  url = `http://localhost:${proxy.address().port}`;
}

const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
try {
  const page = await browser.newPage({ viewport: { width: 1480, height: 1100 } });
  page.on("pageerror", (e) => console.error("page error:", e.message));
  await page.goto(url);
  await page.getByRole("button", { name: /New report/ }).first().click();
  await page.locator("#add-data-heading").waitFor();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: bytesPerSecond, uploadThroughput: bytesPerSecond });

  const started = Date.now();
  await page.locator('input[type=file][accept*="csv"]').first().setInputFiles(csv);
  await page.waitForFunction(() => Object.values(window.__qc?.dataStatus.getState().sources ?? {}).some((s) => s.state === "ready"), null, { timeout: 600_000 });
  console.log(`uploaded ${rows.toLocaleString()} rows in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  await page.getByRole("button", { name: "Close", exact: true }).click();

  const result = await page.evaluate(async (runs) => {
    const qc = window.__qc;
    const doc = () => qc.doc.getState();
    const ds = doc().report.dataSources[0];
    const pageId = doc().report.pages[0].id;
    const id = (sourceName) => ds.fields.find((f) => f.sourceName === sourceName).id;
    const dim = (name, extra) => ({ fieldId: id(name), ...extra });
    const sum = (name) => ({ fieldId: id(name), agg: "sum" });
    const widget = (wid, type, [x, y, w, h], query, extra) => ({
      id: wid, type, dataSourceId: ds.id, layout: { x, y, w, h }, style: {},
      query: { dimensions: [], metrics: [], filters: [], sort: [], ...query }, ...extra,
    });

    // Settled: no query is running and none started for a while, since a chart may ask again once its first answer is in.
    const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
    const entries = () => [...qc.queries.getState().entries.values()];
    const loading = () => entries().some((e) => e.status === "loading") || document.querySelector('[aria-busy="true"]') !== null;
    const settled = async () => {
      const from = performance.now();
      let quietSince = 0;
      for (let quiet = 0; quiet < 18; ) {
        await frame();
        if (loading()) quiet = 0;
        else if (quiet++ === 0) quietSince = performance.now();
        if (performance.now() - from > 60_000) throw new Error("queries did not settle");
      }
      const failed = entries().find((e) => e.status === "error");
      if (failed) throw new Error(`a query failed: ${failed.error}`);
      return quietSince;
    };
    const timed = async (action) => {
      const from = performance.now();
      action();
      return (await settled()) - from;
    };

    const last90 = { dateRange: { kind: "fixed", from: "2024-10-02", to: "2024-12-30" } };
    const compared = { ...last90, comparison: "previousPeriod" };
    const out = {};
    out["first dashboard"] = [await timed(() => {
      for (const w of [
        widget("p-card", "scorecard", [0, 3, 12, 6], { metrics: [sum("revenue")] }, compared),
        widget("p-bar", "bar", [12, 3, 18, 11], { dimensions: [dim("category"), dim("channel")], metrics: [sum("revenue")] }, compared),
        widget("p-line", "line", [30, 3, 18, 11], { dimensions: [dim("date", { granularity: "week" })], metrics: [sum("revenue")] }, compared),
        widget("p-table", "table", [0, 14, 30, 12], { dimensions: [dim("country"), dim("product")], metrics: [sum("units"), sum("revenue")], sort: [{ column: "m1", dir: "desc" }] }, { ...compared, style: { showTotals: true, pageSize: 10 } }),
        widget("p-pie", "pie", [30, 14, 18, 12], { dimensions: [dim("category")], metrics: [sum("revenue")] }, last90),
        widget("c-region", "fixedlist", [0, 0, 12, 3], { dimensions: [dim("region")] }),
        widget("c-channel", "fixedlist", [12, 0, 12, 3], { dimensions: [dim("channel")] }),
        widget("c-date", "daterange", [24, 0, 16, 3], { dimensions: [dim("date")] }),
      ]) doc().addWidget(pageId, w);
    })];
    // An empty chart is quick to answer, so it would make every number here look good.
    if (entries().some((e) => e.status === "ready" && e.response.results?.main?.rows.length === 0)) throw new Error("a chart has no data");

    const filter = (key, clause) => qc.ui.getState().setFilter(key, { dataSourceId: ds.id, sourceWidgetId: key.replace(/^xf:/, ""), clause });
    const oneOf = (name, values) => ({ kind: "in", dimension: dim(name), values });
    const day = (month, date) => new Date(Date.UTC(2023, month, date)).toISOString().slice(0, 10);
    const subsets = (list) => Array.from({ length: 2 ** list.length - 2 }, (_, m) => list.filter((_, b) => ((m + 1) >> b) & 1));
    const calculated = { id: "perf-calc", name: "Per unit", sourceName: "", type: "number", role: "metric" };
    doc().apply((r) => { r.dataSources[0].fields.push({ ...calculated, formula: `[${id("revenue")}] * 2` }); });

    // A repeated value would be answered from the browser's cache, so each action is new.
    const interactions = {
      "control filter": subsets(["Online", "Retail", "Wholesale", "Marketplace", "Partner"]).map((v) => () => filter("c-channel", oneOf("channel", v))),
      "cross-filter": subsets(["Electronics", "Home", "Outdoor", "Office"]).map((v) => () => filter("xf:p-bar", oneOf("category", v))),
      "date range": Array.from({ length: 12 }, (_, i) => () => filter("c-date", { kind: "range", dimension: dim("date"), from: day(i, 1), to: day(i + 2, 20) })),
      "add a chart": ["country", "product", "region", "channel", "category"].map((name, i) => () => doc().addWidget(pageId, widget(`p-new-${i}`, "bar", [(i % 2) * 24, 30 + (i >> 1) * 10, 24, 10], { dimensions: [dim(name)], metrics: [sum("units")] }))),
      "change a metric": ["avg", "min", "max", "count", "median"].map((agg) => () => doc().updateWidget("p-bar", (w) => { w.query.metrics[0] = { fieldId: id("units"), agg }; })),
      "edit a formula": Array.from({ length: 12 }, (_, i) => () => doc().apply((r) => {
        r.dataSources[0].fields.find((f) => f.id === calculated.id).formula = `[${id("revenue")}] * ${i + 3}`;
        r.pages[0].widgets.find((w) => w.id === "p-bar").query.metrics[0] = { fieldId: calculated.id, agg: "sum" };
      })),
      // Each leaves a set of types not seen before, which is a new table on the server.
      "change a type": [["returned", "text"], ["returned", "number"], ["country", "number"], ["product", "number"], ["channel", "number"]].map(([name, type]) => () => doc().updateField(ds.id, id(name), { type, typeOverridden: true })),
    };
    for (const [name, actions] of Object.entries(interactions)) {
      out[name] = [];
      for (const action of actions.slice(0, runs)) out[name].push(await timed(action));
      qc.ui.getState().clearAllFilters();
      await settled();
    }
    return out;
  }, runs);

  console.log(`\nms until every result is in, with ${delay} ms of network delay:`);
  for (const [name, samples] of Object.entries(result)) {
    const sorted = samples.toSorted((a, b) => a - b);
    console.log(`${name.padEnd(18)} median ${sorted[sorted.length >> 1].toFixed(0).padStart(5)}   max ${sorted.at(-1).toFixed(0).padStart(5)}`);
  }
  const json = flag("json", undefined);
  if (json) writeFileSync(json, JSON.stringify(result, null, 1));
} finally {
  await browser.close();
  proxy?.close();
  if (server && server.exitCode === null) {
    server.kill();
    await new Promise((r) => server.once("exit", r));
  }
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
}
