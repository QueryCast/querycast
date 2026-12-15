---
name: test-querycast-app
description: Run QueryCast against throwaway data and walk a change through it in a real browser. Use to verify a user-visible change, take before/after screenshots for a PR, or reproduce a UI bug.
---

# Test the QueryCast app

Verify in a real browser before handing back a user-visible change. Use your harness's browser tool (a built-in
browser panel or preview tool) if it has one. If it reports no browser or no tab, try opening a tab before giving up on
it. Fall back to a short Playwright script only when the tool is missing or opening fails. Do not install another
automation system.

## Start it

Start servers from your own shell so they stop with your session, pick a free port (other checkouts may be running
e2e on the defaults), and stop them when done. Stop only the process you started; never kill by name or pattern.

Build once, then run against a throwaway data directory outside the repo:
`VITE_PERF_HANDLE=1 bun run build && bun server/main.ts --port <port> --data-dir <scratch dir>`. It defaults to
`--auth none`, bound to localhost; view and edit links need
`--auth accounts --base-url http://localhost:<port>`. Never point `--data-dir` at real data.

To see edits without rebuilding, put the Vite dev server in front of it:
`QUERYCAST_DEV_SERVER=http://127.0.0.1:<port> bun run dev --port <other port> --strictPort`.

## Get data in

- **Sample data:** "New report", then "Try sample data". The arrow next to it picks 10K to 1M rows.
- **Your own CSV:** `node scripts/gen-csv.mjs <scratch>/sales.csv --rows 10000` (see its usage line for number
  formats and delimiters), then drop it on the page.
- **Google Sheets and BigQuery** need Google, which you don't have. Their real-app flows run against fakes in the e2e
  server (`server/test/e2eMain.ts`). Run the matching `google` project spec (`bound-sheets`, `refresh-failures`,
  `broken-sources`, `bindings-lifecycle` or `bigquery`) and read its trace instead of hand-driving the fakes:
  `PW_SERVERS=google bunx playwright test --project=google e2e/server/<name>.spec.ts --trace on`.

## Inspect state

`window.__qc` exposes the app's state: the Zustand stores `doc` (the report), `ui` (including active filters and drill
paths), `queries` (query results by request) and `dataStatus`, each read with `.getState()`, plus `serialize()` for the report
JSON. It exists under `bun run dev` and in a build made with `VITE_PERF_HANDLE=1`. Read from it to
confirm what the screen shows. Change state through the UI, not the stores, unless you are setting up a precondition.

## Walk the change

Use it the way a user would, then check the surfaces in AGENTS.md ("Hit every surface") that apply:

- edit mode, and view mode (the server's view link for sharing changes);
- a narrow window (about 600px wide) as well as a wide one;
- long-running actions: the trigger disables, shows progress and reports the outcome; repeat clicks run once.

Look at layout, hierarchy and spacing as well as behaviour, and fix anything rough before handing back.

## Screenshots for the PR

Take before (on `main`) and after captures of the same state. Save them outside the repo and upload them to the PR;
never commit them.
