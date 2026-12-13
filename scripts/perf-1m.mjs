#!/usr/bin/env node
// Usage: node scripts/perf-1m.mjs [--csv path] [--rows 1000000] [--runs 12] [--url url] [--prod] [--no-breakdown] [--verbose] [--json out.json] [--trace trace.json] [--cpuprofile out.cpuprofile]
// Measures 1M-row filter/cross-filter latency (target ~200 ms) until every widget query settles and paints twice.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const rows = Number(flag("rows", "1000000"));
const runs = Number(flag("runs", "12"));
const csv = resolve(flag("csv", join(tmpdir(), `querycast-perf-${rows}.csv`)));
const prod = args.includes("--prod");
let url = flag("url", undefined);

if (!existsSync(csv)) {
  console.error(`generating ${csv}`);
  const gen = spawnSync("node", ["scripts/gen-csv.mjs", csv, "--rows", String(rows), "--numbers", "plain", "--end", "2024-12-30"], { stdio: "inherit" });
  if (gen.status !== 0) process.exit(1);
}

let server;
if (!url) {
  const port = process.env.PERF_PORT ?? "5719";
  url = `http://localhost:${port}`;
  if (prod) {
    const outDir = mkdtempSync(join(tmpdir(), "querycast-perf-dist-"));
    console.error(`building into ${outDir}`);
    const build = spawnSync("bunx", ["vite", "build", "--outDir", outDir, "--emptyOutDir"], {
      stdio: ["ignore", "ignore", "inherit"],
      env: { ...process.env, VITE_PERF_HANDLE: "1" },
    });
    if (build.status !== 0) process.exit(1);
    server = spawn("bunx", ["vite", "preview", "--outDir", outDir, "--port", port, "--strictPort"], { stdio: "ignore", detached: true });
  } else {
    server = spawn("bun", ["run", "dev", "--port", port, "--strictPort"], { stdio: "ignore", detached: true });
  }
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(url)).ok) break;
    } catch {
    }
    if (i > 100) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 300));
  }
}

const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
try {
  const page = await browser.newPage({ viewport: { width: 1480, height: 1100 } });
  page.on("pageerror", (e) => console.error("page error:", e.message));
  await page.goto(url);
  const t0 = Date.now();
  await page.locator("aside input[type=file]").setInputFiles(csv);
  await page.getByRole("button", { name: "Add", exact: true }).first().waitFor({ state: "visible" });
  await page.waitForFunction(() => window.__qc?.doc.getState().report.dataSources.length === 1, null, { timeout: 600_000 });
  await page.getByRole("button", { name: "Close", exact: true }).click({ timeout: 600_000 });
  console.log(`${server ? (prod ? "production build" : "dev build") : url}: loaded ${rows.toLocaleString()} rows in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  const trace = flag("trace", undefined);
  if (trace) {
    await browser.startTracing(page, {
      path: trace,
      categories: ["devtools.timeline", "blink.user_timing", "v8.execute", "disabled-by-default-devtools.timeline"],
    });
  }
  const cpuprofile = flag("cpuprofile", undefined);
  const cdp = cpuprofile ? await page.context().newCDPSession(page) : null;
  if (cdp) {
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 100 });
    await cdp.send("Profiler.start");
  }
  const result = await page.evaluate(async ({ runs, breakdown }) => {
    const qc = window.__qc;
    const doc = qc.doc.getState();
    const ds = doc.report.dataSources[0];
    const id = (sourceName) => ds.fields.find((f) => f.sourceName === sourceName).id;
    // Positions below are on the old 24-column, 36 px-row grid; convert them as the v2 -> v3 report migration does.
    const layout = (x, y, w, h) => ({ x: x * 2, y: Math.ceil(y * 1.5), w: w * 2, h: Math.ceil((y + h) * 1.5) - Math.ceil(y * 1.5) });
    const base = (wid, type, l, query, extra = {}) => ({
      id: wid, type, dataSourceId: ds.id, layout: l, style: {},
      query: { dimensions: [], metrics: [], filters: [], sort: [], ...query }, ...extra,
    });
    const range = { kind: "relative", preset: "last90", anchor: "latest" };
    const sum = (name) => ({ fieldId: id(name), agg: "sum" });
    const widgets = [
      base("p-card", "scorecard", layout(0, 2, 6, 4), { metrics: [sum("revenue")] }, { dateRange: range, comparison: "previousPeriod" }),
      base("p-bar", "bar", layout(6, 2, 9, 7), { dimensions: [{ fieldId: id("category") }, ...(breakdown ? [{ fieldId: id("channel") }] : [])], metrics: [sum("revenue")] }, { dateRange: range, comparison: "previousPeriod" }),
      base("p-line", "line", layout(15, 2, 9, 7), { dimensions: [{ fieldId: id("date"), granularity: "week" }], metrics: [sum("revenue")] }, { dateRange: range, comparison: "previousPeriod" }),
      base("p-table", "table", layout(0, 9, 15, 8), { dimensions: [{ fieldId: id("country") }, { fieldId: id("product") }], metrics: [sum("units"), sum("revenue")], sort: [{ column: "m1", dir: "desc" }] }, { dateRange: range, comparison: "previousPeriod", style: { showTotals: true, pageSize: 10 } }),
      base("p-pie", "pie", layout(15, 9, 9, 8), { dimensions: [{ fieldId: id("category") }], metrics: [sum("revenue")] }, { dateRange: range }),
      base("c-region", "fixedlist", layout(0, 0, 6, 2), { dimensions: [{ fieldId: id("region") }] }),
      base("c-channel", "fixedlist", layout(6, 0, 6, 2), { dimensions: [{ fieldId: id("channel") }] }),
      base("c-date", "daterange", layout(12, 0, 8, 2), { dimensions: [{ fieldId: id("date") }] }),
    ];
    const pageId = doc.report.pages[0].id;
    for (const w of widgets) doc.addWidget(pageId, w);

    const events = new Map(); // key -> { sql, start, end }
    qc.query.subscribe((state) => {
      const now = performance.now();
      for (const [key, e] of Object.entries(state.entries)) {
        const ev = events.get(key);
        if (e.status === "loading" && (!ev || ev.end !== undefined)) events.set(key, { sql: e.sql, start: now });
        else if (e.status !== "loading" && ev && ev.end === undefined) ev.end = now;
      }
    });
    let calls = 0;
    const callLog = [];
    const realRunQuery = qc.query.getState().runQuery;
    qc.query.setState({ runQuery: (sql, opts) => {
      calls++;
      const e = qc.query.getState().entries;
      callLog.push({ at: performance.now(), sql: sql.slice(0, 120), had: Object.values(e).some((x) => x.sql === sql) });
      return realRunQuery(sql, opts);
    } });
    window.__callLog = callLog;

    const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
    const entries = () => qc.query.getState().entries;
    // Settled = every query done and still so after two more painted frames (widgets send their queries at different
    // times, so a quiet moment between them is not the end).
    const settle = async (before, requireFresh = true) => {
      const started = performance.now();
      const idle = () => Object.values(entries()).every((e) => e.status !== "loading");
      for (;;) {
        await frame();
        const fresh = Object.keys(entries()).some((k) => !before.has(k));
        if ((fresh || !requireFresh) && idle()) {
          const callsAt = calls;
          await frame();
          await frame();
          if (idle() && calls === callsAt) break;
        }
        if (performance.now() - started > 20_000) {
          const now = Object.values(entries());
          const errors = now.filter((e) => e.status === "error").map((e) => `${e.error} :: ${e.sql.slice(0, 160)}`);
          throw new Error(`no settle: ${now.length} entries, fresh=${fresh}, errors=${JSON.stringify(errors.slice(0, 3))}`);
        }
      }
    };
    const set = (key, clause) => qc.ui.getState().setFilter(key, { dataSourceId: ds.id, sourceWidgetId: key.replace(/^xf:/, ""), clause });
    const inClause = (name, values) => ({ kind: "in", dimension: { fieldId: id(name) }, values });
    const dateClause = (from, to) => ({ kind: "range", dimension: { fieldId: id("date") }, from, to });
    const iso = (d) => d.toISOString().slice(0, 10);
    const regions = ["EMEA", "Americas", "APAC"];
    const channels = ["Online", "Retail", "Wholesale", "Marketplace", "Partner"];
    const categories = ["Electronics", "Home", "Outdoor", "Office"];

    async function timed(action, requireFresh = true) {
      const before = new Set(Object.keys(entries()));
      const callsBefore = calls;
      const t = performance.now();
      action();
      await settle(before, requireFresh);
      const end = performance.now();
      performance.measure("interaction", { start: t, end }); // marks the window in a --trace
      const fresh = [...events.entries()]
        .filter(([k, e]) => !before.has(k) && e.start >= t && e.end !== undefined)
        .map(([, e]) => e)
        .sort((a, b) => a.end - b.end);
      // The worker runs one query at a time: a query executes from when it was sent or the previous one finished.
      let prevEnd = t;
      let worker = 0;
      const detail = fresh.map((e) => {
        const exec = e.end - Math.max(e.start, prevEnd);
        prevEnd = e.end;
        worker += exec;
        return { exec, sql: e.sql };
      });
      const first = fresh.length ? Math.min(...fresh.map((e) => e.start)) : end;
      const last = fresh.length ? fresh[fresh.length - 1].end : end;
      return {
        total: end - t,
        pre: first - t,
        worker,
        idle: last - first - worker,
        post: end - last,
        queries: fresh.length,
        calls: calls - callsBefore,
        detail,
        log: callLog.slice(callsBefore).map((c) => ({ ...c, at: c.at - t })),
      };
    }

    await new Promise((r) => setTimeout(r, 1500)); // widgets mount and start their first queries
    await timed(() => {}, false);
    await timed(() => set("c-region", inClause("region", ["APAC", "EMEA", "Americas"]))); // warm-up: all queries run once, cold

    // Every value of an interaction is new (a repeat would be served from the query cache and measure nothing).
    const subsets = (list) => Array.from({ length: 2 ** list.length - 1 }, (_, m) => list.filter((_, b) => ((m + 1) >> b) & 1));
    const interactions = {
      "region control": subsets(regions).filter((values) => values.length < regions.length).map((values) => () => set("c-region", inClause("region", values))),
      "channel control": subsets(channels).map((values) => () => set("c-channel", inClause("channel", values))),
      "date range control": Array.from({ length: 31 }, (_, i) => () => set("c-date", dateClause(iso(new Date(Date.UTC(2023, i % 12, 1 + i))), iso(new Date(Date.UTC(2023, (i % 12) + 2, 20 + i)))))),
      "bar cross-filter": subsets(categories).map((values) => () => set("xf:p-bar", inClause("category", values))),
    };
    const out = {};
    for (const [name, actions] of Object.entries(interactions)) {
      const samples = [];
      for (const action of actions.slice(0, runs)) samples.push(await timed(action));
      out[name] = samples;
    }
    return out;
  }, { runs, breakdown: !args.includes("--no-breakdown") });
  if (trace) await browser.stopTracing();
  if (cdp) writeFileSync(cpuprofile, JSON.stringify((await cdp.send("Profiler.stop")).profile));

  const pct = (xs, p) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];
  const med = (xs) => pct(xs, 0.5);
  const f = (n, w = 5) => n.toFixed(0).padStart(w);
  const shape = (sql) => sql.replace(/'[^']*'/g, "?").replace(/\b\d+(\.\d+)?\b/g, "#").replace(/\s+/g, " ");
  if (args.includes("--verbose")) {
    for (const [name, samples] of Object.entries(result)) {
      console.log(`\n${name}: median execution time per query shape (ms), runs it appeared in`);
      const groups = new Map();
      for (const s of samples) for (const q of s.detail) {
        const k = shape(q.sql);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(q.exec);
      }
      for (const [k, xs] of [...groups].sort((a, b) => med(b[1]) - med(a[1]))) {
        console.log(`  ${f(med(xs))}  x${String(xs.length).padEnd(3)} ${k.slice(0, 170)}`);
      }
    }
  }
  console.log(`\nper interaction, ${runs} runs each (ms): total = change -> all queries settled and painted twice; split by medians`);
  for (const [name, samples] of Object.entries(result)) {
    const col = (k) => samples.map((s) => s[k]);
    const totals = col("total");
    console.log(
      `${name.padEnd(20)} median ${f(med(totals))}  p95 ${f(pct(totals, 0.95))}  max ${f(Math.max(...totals))}` +
        `   pre ${f(med(col("pre")), 3)}  worker ${f(med(col("worker")), 3)}  idle ${f(med(col("idle")), 3)}  post ${f(med(col("post")), 3)}` +
        `   queries ${med(col("queries"))} of ${med(col("calls"))} calls`,
    );
  }
  const json = flag("json", undefined);
  if (json) writeFileSync(json, JSON.stringify(result, null, 1));
} finally {
  await browser.close();
  // bun/bunx run the server as a child: stop the whole process group.
  if (server) process.kill(-server.pid);
}
