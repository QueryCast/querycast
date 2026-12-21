import { expect, test, type Locator, type Page } from "@playwright/test";

import type { useDocumentStore } from "../src/document/store";
import { openReportWithCsv, TINY_SAMPLE_CSV, TINY_SAMPLE_EMEA_COUNT } from "./sampleCsv";

type Clause = { kind: "in"; dimension: { fieldId: string; granularity?: string }; values: unknown[] } | { kind: "range"; dimension: { fieldId: string }; from?: string | number; to?: string | number } | { kind: "contains"; dimension: { fieldId: string }; text: string };
type Handle = {
  doc: { getState(): { report: { theme: { palette: string[] }; pages: { widgets: { id: string; type: string; defaultFilter?: Clause; defaultDateRange?: unknown; drill?: unknown }[] }[] }; loadReport(r: unknown): void } & Pick<ReturnType<typeof useDocumentStore.getState>, "updateWidget"> };
  ui: { getState(): { selectedWidgetId: string | null; filters: Record<string, { clause: Clause }>; drill: Record<string, unknown[]> } };
  queries: { getState(): { entries: Map<string, { status: string }> } };
};
type W = { __qc: Handle };

const widgets = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.doc.getState().report.pages[0]!.widgets);
const filters = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.ui.getState().filters);
const drillState = (page: Page) => page.evaluate(() => (window as unknown as W).__qc.ui.getState().drill);
const hasReadyQuery = (page: Page, ...fragments: string[]) =>
  page.evaluate((f) => [...(window as unknown as W).__qc.queries.getState().entries].some(([request, e]) => e.status === "ready" && f.every((x) => request.includes(x))), fragments);

async function openSample(page: Page) {
  // Starts at the pinned date and keeps running (a frozen clock via pauseAt stalls chart animations).
  await page.clock.install({ time: new Date("2024-12-31T12:00:00Z") });
  await openReportWithCsv(page, TINY_SAMPLE_CSV);
}

async function add(page: Page, name: RegExp): Promise<Locator> {
  const before = (await widgets(page)).length;
  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name }).click();
  await expect.poll(async () => (await widgets(page)).length).toBe(before + 1);
  const w = (await widgets(page)).at(-1)!;
  return page.locator(`[data-widget-id="${w.id}"]`);
}

async function clickPlot(page: Page, card: Locator, at = 0.53, modifier?: "Control") {
  await expect(card.locator(".opacity-50")).toHaveCount(0);
  await expect(card.locator('[data-echarts="ready"]')).toBeVisible();
  const box = (await card.boundingBox())!;
  if (modifier) await page.keyboard.down(modifier);
  await page.mouse.click(box.x + box.width * at, box.y + box.height * 0.6);
  if (modifier) await page.keyboard.up(modifier);
}
const clickMiddleBar = (page: Page, card: Locator, modifier?: "Control") => clickPlot(page, card, 0.53, modifier);

const chips = (page: Page) => page.locator("[data-filter-chip]");

test("controls: dropdown, multi-select and date range filter the page, defaults survive a reload", async ({ page }) => {
  await openSample(page);
  const dropdown = await add(page, /Dropdown/);
  await add(page, /Date range/);
  await add(page, /Scorecard/);
  await expect(chips(page)).toHaveCount(0);

  await dropdown.getByRole("button", { name: /region: All/i }).click();
  await expect(page.getByRole("option", { name: /^All/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /EMEA/ })).toContainText(String(TINY_SAMPLE_EMEA_COUNT));
  await page.getByRole("option", { name: /EMEA/ }).click();
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toContainText("Region");
  await expect(chips(page).first()).toContainText("EMEA");
  await expect.poll(() => hasReadyQuery(page, '"agg":"sum"', '"values":["EMEA"]')).toBe(true);
  await dropdown.getByRole("button", { name: /region: EMEA/i }).click();
  await expect(page.getByRole("option", { name: /APAC/ })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: /range: All time/ }).click();
  await page.getByRole("option", { name: "Last 30 days" }).click();
  await expect(chips(page)).toHaveCount(2);
  await expect(chips(page).nth(1)).toContainText("Date");
  await expect(chips(page).nth(1)).toContainText("–");
  await expect.poll(() => hasReadyQuery(page, '"agg":"sum"', '"values":["EMEA"]', '"kind":"range"')).toBe(true);

  await chips(page).nth(1).getByRole("button", { name: /Remove filter/ }).click();
  await expect(chips(page)).toHaveCount(1);
  await dropdown.getByText("Region", { exact: true }).click(); // selects the control (its label is not a button)
  await page.getByRole("button", { name: "Use current value as default" }).click();
  const withDefault = (await widgets(page)).find((w) => w.type === "dropdown")!;
  expect(withDefault.defaultFilter).toMatchObject({ kind: "in", values: ["EMEA"] });

  await page.getByRole("button", { name: "Clear all" }).click();
  await expect(chips(page)).toHaveCount(0);
  await expect(dropdown.getByRole("button", { name: /region: All/i })).toBeVisible();
});

test("input box, slider and checkbox filter the page, reset with Clear all and keep saved defaults", async ({ page }) => {
  await openSample(page);
  const search = await add(page, /Input box/);
  const slider = await add(page, /^Slider/);
  const returned = await add(page, /^Checkbox/);
  await add(page, /Scorecard/);
  await expect(chips(page)).toHaveCount(0);

  const box = search.getByRole("textbox", { name: /contains/i });
  await box.fill("emea");
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toContainText("emea");
  await expect.poll(() => hasReadyQuery(page, '"agg":"sum"', '"text":"emea"')).toBe(true);
  await box.fill("50%");
  await expect.poll(() => hasReadyQuery(page, '"agg":"sum"', '"text":"50%"')).toBe(true);
  await box.fill("emea");
  await expect(chips(page)).toHaveCount(1);
  await expect.poll(() => hasReadyQuery(page, '"agg":"sum"', '"text":"emea"')).toBe(true);

  const lower = slider.getByRole("slider", { name: /minimum/ });
  const upper = slider.getByRole("slider", { name: /maximum/ });
  await expect(upper).toBeEnabled();
  const max = Number(await upper.getAttribute("max"));
  expect(max).toBeGreaterThan(Number(await lower.getAttribute("min")));
  await expect(upper).toHaveValue(String(max));
  await lower.fill(String(Math.floor(max / 2)));
  await expect(chips(page)).toHaveCount(2);
  await expect.poll(() => hasReadyQuery(page, '"agg":"sum"', `"from":${Math.floor(max / 2)}`)).toBe(true);

  const tick = returned.getByRole("checkbox");
  await tick.check();
  await expect(chips(page)).toHaveCount(3);
  await expect.poll(() => hasReadyQuery(page, '"agg":"sum"', '"values":[true]')).toBe(true);
  await tick.uncheck();
  await expect(chips(page)).toHaveCount(2);
  await tick.check();
  await expect(chips(page)).toHaveCount(3);

  await search.getByText("Region", { exact: true }).click();
  await page.getByRole("button", { name: "Use current value as default" }).click();
  expect((await widgets(page)).find((w) => w.type === "input")!.defaultFilter).toEqual({ kind: "contains", dimension: { fieldId: "region" }, text: "emea" });

  await page.getByRole("button", { name: "Clear all" }).click();
  await expect(chips(page)).toHaveCount(0);
  await expect(box).toHaveValue("");
  await expect(lower).toHaveValue(await lower.getAttribute("min") ?? "");
  await expect(tick).not.toBeChecked();
});

test("cascading options: dropdowns load on open, opt out of cascading, and fixed-size lists filter on canvas", async ({ page }) => {
  await openSample(page);
  const regions = await add(page, /^Dropdown/);
  const countries = await add(page, /^Multi-select/);
  await page.getByRole("combobox", { name: "Control field" }).click();
  await page.getByRole("option", { name: "Country", exact: true }).click();

  await regions.getByRole("button", { name: "Region: All" }).click();
  await page.getByRole("option", { name: /EMEA/ }).click();
  const controlQueries = () =>
    page.evaluate(() => [...(window as unknown as W).__qc.queries.getState().entries.keys()].filter((request) => !request.includes('"kind":"distinctValues"')).length);
  expect(await controlQueries()).toBe(1);

  const trigger = countries.getByRole("button", { name: "Country: All" });
  await trigger.click();
  const choices = page.getByRole("listbox", { name: "Values" });
  await expect(choices.getByRole("option", { name: /Germany/ })).toBeVisible();
  await expect(choices.getByRole("option", { name: /Japan/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await countries.getByText("Country", { exact: true }).click();
  const cascade = page.getByRole("switch", { name: "Cascading options" });
  await expect(cascade).toBeChecked();
  await cascade.click();
  await expect(cascade).not.toBeChecked();
  await trigger.click();
  await expect(choices.getByRole("option", { name: /Japan/ })).toBeVisible();
  await page.keyboard.press("Escape");

  const fixedList = await add(page, /^Fixed-size list/);
  await page.getByRole("combobox", { name: "Control field" }).click();
  await page.getByRole("option", { name: "Country", exact: true }).click();
  const list = fixedList.getByRole("listbox", { name: "Values" });
  await expect(list.getByRole("option", { name: /Germany/ })).toBeVisible();
  await expect(list.getByRole("option", { name: /Japan/ })).toHaveCount(0);

  const germany = list.getByRole("option", { name: /Germany/ });
  const france = list.getByRole("option", { name: /France/ });
  await germany.click();
  await france.click();
  await expect(germany).toHaveAttribute("aria-selected", "true");
  await expect(france).toHaveAttribute("aria-selected", "true");
  await expect(chips(page).last()).toContainText("Germany");
  await expect(chips(page).last()).toContainText("France");
  await fixedList.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(chips(page)).toHaveCount(1);
  await expect(germany).toHaveAttribute("aria-selected", "false");
});

test("date range control: presets, calendar Apply/Cancel, and relative defaults re-resolved on open", async ({ page }) => {
  await openSample(page);
  const range = await add(page, /Date range/);
  await add(page, /Scorecard/);
  const regions = await add(page, /^Multi-select/);
  const trigger = range.locator("button.qc-control-trigger");
  await expect(trigger).toHaveAccessibleName(/range: All time/, { timeout: 20_000 });

  await trigger.click();
  await page.getByRole("option", { name: /Last 7 days/ }).click();
  await expect(page.getByRole("listbox", { name: "Presets" })).toHaveCount(0);
  await expect(trigger).toContainText("Last 7 days");
  await expect(trigger).toHaveAccessibleName(/range: Last 7 days .+/);

  await trigger.click();
  const days = page.getByRole("grid").last().getByRole("button", { name: /\d{4}$/ });
  await days.nth(2).click();
  await expect(page.getByText("Pick an end date")).toBeVisible();
  await expect(page.getByRole("button", { name: "Apply" })).toBeDisabled();
  await days.nth(9).click();
  await expect(trigger).toContainText("Last 7 days");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(trigger).not.toContainText("Last 7 days");
  await expect(trigger).toHaveAccessibleName(/range: .*3.*10/);

  await trigger.click();
  await page.getByRole("grid").last().getByRole("button", { name: /\d{4}$/ }).nth(0).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(trigger).toHaveAccessibleName(/range: .*3.*10/);

  await trigger.click();
  await page.getByRole("option", { name: "Last 30 days" }).click();
  await expect(chips(page)).toHaveCount(1);
  await regions.getByRole("button", { name: "Region: All" }).click();
  const emea = page.getByRole("listbox", { name: "Values" }).getByRole("option", { name: /EMEA/ });
  await expect(emea).toBeVisible();
  await expect(emea).not.toContainText(String(TINY_SAMPLE_EMEA_COUNT));
});

test("right-click on a bar: Filter by / Drill into, Esc closes (edit and view mode)", async ({ page }) => {
  await openSample(page);
  const bar = await add(page, /Bar chart/);
  const barId = (await widgets(page))[0]!.id;
  await expect(bar.locator("canvas").first()).toBeVisible({ timeout: 20_000 });
  const menu = page.getByRole("menu", { name: "Chart element actions" });
  const rightClickMiddleBar = async () => {
    await expect(bar.locator(".opacity-50")).toHaveCount(0);
    await expect(bar.locator('[data-echarts="ready"]')).toBeVisible();
    const box = (await bar.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.53, box.y + box.height * 0.6, { button: "right" });
  };

  await rightClickMiddleBar();
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveCount(1);
  await expect(menu.getByRole("menuitem", { name: /^Filter by / })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as W).__qc.ui.getState().selectedWidgetId)).toBe(barId);

  await rightClickMiddleBar();
  await menu.getByRole("menuitem", { name: /^Filter by / }).click();
  await expect(menu).toHaveCount(0);
  await expect(chips(page)).toHaveCount(1);
  expect((await filters(page))[`xf:${barId}`]).toBeDefined();
  await page.getByRole("button", { name: "Clear all" }).click();

  await page.evaluate((id) => {
    (window as unknown as { __qc: { doc: { getState(): { updateWidget(id: string, fn: (w: { drill?: unknown }) => void): void } } } }).__qc.doc
      .getState()
      .updateWidget(id, (w) => void (w.drill = { hierarchy: [{ fieldId: "region" }, { fieldId: "country" }] }));
  }, barId);
  await rightClickMiddleBar();
  await expect(menu.getByRole("menuitem")).toHaveCount(2);
  await menu.getByRole("menuitem", { name: /^Drill into / }).click();
  await expect.poll(async () => Object.keys(await drillState(page))).toEqual([barId]);
  await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText(/All\s*[A-Za-z]+/);
  await expect(page.getByRole("navigation", { name: "Breadcrumb" }).locator("[aria-current=location]")).toBeVisible();

  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "All" }).click();
  await expect.poll(async () => Object.keys(await drillState(page))).toEqual([]);
  await page.getByRole("button", { name: "View", exact: true }).click();
  await expect(bar.locator(".opacity-50")).toHaveCount(0);
  await rightClickMiddleBar();
  await expect(menu.getByRole("menuitem")).toHaveCount(2);
  await page.mouse.click(5, 5);
  await expect(menu).toHaveCount(0);
});

test("cross-filtering: click a bar, chip, toggle, additive select, Esc clears", async ({ page }) => {
  await openSample(page);
  const bar = await add(page, /Bar chart/);
  const card = await add(page, /Scorecard/);
  const barId = (await widgets(page))[0]!.id;
  const scorecardId = (await widgets(page))[1]!.id;
  await expect(bar.locator("canvas").first()).toBeVisible({ timeout: 20_000 });

  await card.locator(".qc-card").click({ position: { x: 10, y: 10 } });
  expect(await page.evaluate(() => (window as unknown as W).__qc.ui.getState().selectedWidgetId)).toBe(scorecardId);
  await clickMiddleBar(page, bar);
  expect(await page.evaluate(() => (window as unknown as W).__qc.ui.getState().selectedWidgetId)).toBe(barId);
  expect(Object.keys(await filters(page))).toEqual([]);

  await clickMiddleBar(page, bar);
  await expect(chips(page)).toHaveCount(1);
  const key = `xf:${barId}`;
  const first = (await filters(page))[key]!.clause as Extract<Clause, { kind: "in" }>;
  expect(first.dimension.fieldId).toBe("region");
  expect(first.values).toHaveLength(1);
  await expect(chips(page).first()).toContainText(String(first.values[0]));
  await expect.poll(() => hasReadyQuery(page, '"agg":"sum"', `"values":["${first.values[0]}"]`)).toBe(true);
  await expect.poll(() => page.evaluate((id) => document.querySelector(`[data-widget-id="${id}"]`)?.textContent ?? "", scorecardId)).toMatch(/\d/);

  await clickMiddleBar(page, bar);
  await expect(chips(page)).toHaveCount(0);

  await clickMiddleBar(page, bar);
  await expect(chips(page)).toHaveCount(1);
  await clickPlot(page, bar, 0.28, "Control");
  await expect.poll(async () => ((await filters(page))[key]?.clause as { values: unknown[] } | undefined)?.values.length).toBe(2);

  await page.keyboard.press("Escape");
  await expect(chips(page)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as W).__qc.ui.getState().selectedWidgetId)).toBe(barId);

  await clickMiddleBar(page, bar);
  await expect(chips(page)).toHaveCount(1);
  await chips(page).first().getByRole("button", { name: /Remove filter/ }).click();
  await expect(chips(page)).toHaveCount(0);
  await clickMiddleBar(page, bar);
  await page.getByRole("button", { name: "Clear all" }).click();
  await expect(chips(page)).toHaveCount(0);

  await page.getByRole("switch", { name: "Cross-filtering" }).click();
  await clickMiddleBar(page, bar);
  await expect(chips(page)).toHaveCount(0);
});

test("drill down: root click cross-filters when toggle is off, Drill toggle descends, breadcrumb and arrow go back up", async ({ page }) => {
  await openSample(page);
  const bar = await add(page, /Bar chart/);
  const barId = (await widgets(page))[0]!.id;
  await expect(bar.locator("canvas").first()).toBeVisible({ timeout: 20_000 });

  await page.getByRole("switch", { name: "Enable drill down" }).click();
  await page.getByRole("button", { name: "Add level" }).click();
  await page.getByRole("option", { name: /Country/ }).click();
  const toggle = bar.getByRole("button", { name: "Drill", exact: true });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await clickMiddleBar(page, bar);
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toContainText("Region");
  expect((await drillState(page))[barId]).toBeUndefined();
  await expect(bar.getByRole("navigation", { name: "Breadcrumb" })).toHaveText("All");
  await clickPlot(page, bar, 0.28, "Control");
  const rootClause = (await filters(page))[`xf:${barId}`]?.clause;
  expect(rootClause?.kind === "in" ? rootClause.values : []).toHaveLength(2);
  await page.getByRole("button", { name: "Clear all" }).click();
  await expect(chips(page)).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  await clickMiddleBar(page, bar, "Control");
  await expect.poll(async () => (await drillState(page))[barId]?.length).toBe(1);
  const region = (await drillState(page))[barId]![0] as string;
  expect(Object.keys(await filters(page))).toEqual([]);
  await expect(bar.getByRole("navigation", { name: "Breadcrumb" })).toContainText(region);
  await expect.poll(() => hasReadyQuery(page, `":["${region}"]}`)).toBe(true);

  await expect(toggle).toBeDisabled();
  await clickPlot(page, bar, 0.465);
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toContainText("Country");
  await page.keyboard.press("Escape");
  await expect(chips(page)).toHaveCount(0);

  await bar.getByRole("button", { name: "Drill up" }).click();
  await expect.poll(async () => (await drillState(page))[barId]).toBeUndefined();
  await clickMiddleBar(page, bar);
  await expect.poll(async () => (await drillState(page))[barId]?.length).toBe(1);
  await bar.getByRole("button", { name: "All", exact: true }).click();
  await expect.poll(async () => (await drillState(page))[barId]).toBeUndefined();

  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Add level" }).click();
  await page.getByRole("option", { name: /Category/ }).click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await clickMiddleBar(page, bar);
  await expect(chips(page)).toHaveCount(1);
  expect((await drillState(page))[barId]).toBeUndefined();
});

test("drill down on a date dimension: Year > Quarter > Month > Day in one click", async ({ page }) => {
  await openSample(page);
  const line = await add(page, /Line chart/);
  const id = (await widgets(page))[0]!.id;
  await expect(line.locator("canvas").first()).toBeVisible({ timeout: 20_000 });
  await page.getByRole("switch", { name: "Enable drill down" }).click();
  await page.getByRole("button", { name: /Year › Quarter › Month › Day/ }).click();
  const toggle = line.getByRole("button", { name: "Drill", exact: true });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const drill = (await widgets(page))[0]!.drill as { hierarchy: { granularity: string }[] };
  expect(drill.hierarchy.map((l) => l.granularity)).toEqual(["year", "quarter", "month", "day"]);

  await clickPlot(page, line);
  await expect.poll(async () => (await drillState(page))[id]).toEqual(["2023-01-01"]);
  await expect.poll(() => hasReadyQuery(page, `"${id}":["2023-01-01"]`)).toBe(true);
  await expect(line.getByRole("navigation", { name: "Breadcrumb" })).toContainText("2023");
  await clickPlot(page, line, 0.42);
  await expect.poll(() => hasReadyQuery(page, `"${id}":["2023-01-01","2023-04-01"]`)).toBe(true);
  await expect(line.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Q2 2023");
  await line.getByRole("button", { name: "Drill up" }).click();
  await expect(line.getByRole("navigation", { name: "Breadcrumb" })).not.toContainText("Q2 2023");
});

test("a bar segment filters by both dimensions or just its breakdown, and drills the main dimension", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({
    name: "sales.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("Quarter,Region,Country,Revenue\nQ1,EMEA,France,80\nQ1,APAC,Japan,10\nQ2,EMEA,Germany,20\n"),
  });
  await page.getByRole("button", { name: "Done", exact: true }).click();
  const bar = await add(page, /Bar chart/);
  const scorecard = await add(page, /Scorecard/);
  await page.evaluate(([barId, scorecardId]) => {
    const doc = (window as unknown as W).__qc.doc.getState();
    doc.updateWidget(barId!, (w) => {
      w.query.dimensions = [{ fieldId: "quarter" }, { fieldId: "region" }];
      w.query.metrics = [{ fieldId: "revenue", agg: "sum" }];
      w.query.limit = 1;
      w.style.stacked = true;
      w.drill = { hierarchy: [{ fieldId: "quarter" }, { fieldId: "country" }] };
    });
    doc.updateWidget(scorecardId!, (w) => { w.query.metrics = [{ fieldId: "revenue", agg: "sum" }]; });
  }, (await widgets(page)).map((w) => w.id));
  await expect(bar.locator("canvas").first()).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "View", exact: true }).click();
  await expect(scorecard.getByText("110", { exact: true })).toBeVisible({ timeout: 30_000 });
  const menu = page.getByRole("menu", { name: "Chart element actions" });
  const rightClickSegment = async () => {
    const canvas = bar.locator("canvas").first();
    await expect(canvas).toBeVisible({ timeout: 30_000 });
    await expect(bar.locator(".opacity-50")).toHaveCount(0);
    await expect(bar.locator('[data-echarts="ready"]')).toBeVisible();
    const box = (await canvas.boundingBox())!;
    await canvas.click({ button: "right", position: { x: box.width * 0.53, y: box.height * 0.55 } });
    await expect(menu).toBeVisible();
  };

  await rightClickSegment();
  const segment = menu.getByRole("menuitem", { name: "Filter by Q1 · EMEA", exact: true });
  await expect(segment).toBeVisible();
  await segment.click();
  await expect(chips(page)).toHaveCount(1);
  await expect(chips(page).first()).toContainText("Quarter: Q1");
  await expect(chips(page).first()).toContainText("Region: EMEA");
  await expect(scorecard.getByText("80", { exact: true })).toBeVisible();

  await rightClickSegment();
  await menu.getByRole("menuitem", { name: "Filter by EMEA", exact: true }).click();
  await expect(chips(page).first()).toHaveText("Region: EMEA");
  await expect(scorecard.getByText("100", { exact: true })).toBeVisible();

  await rightClickSegment();
  await menu.getByRole("menuitem", { name: "Drill into Q1", exact: true }).click();
  await expect(chips(page)).toHaveCount(0);
  await expect(bar.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Q1");
  await rightClickSegment();
  await menu.getByRole("menuitem", { name: "Filter by France · EMEA", exact: true }).click();
  await expect(chips(page).first()).toContainText("Country: France");
  await expect(scorecard.getByText("80", { exact: true })).toBeVisible();
});

test("switching reports resets undo, filters and drill state", async ({ page }) => {
  await openSample(page);
  const bar = await add(page, /Bar chart/);
  const barId = (await widgets(page))[0]!.id;
  await expect(bar.locator("canvas").first()).toBeVisible({ timeout: 20_000 });
  await page.getByRole("switch", { name: "Enable drill down" }).click();
  await page.getByRole("button", { name: "Add level" }).click();
  await page.getByRole("option", { name: /Country/ }).click();
  await bar.getByRole("button", { name: "Drill", exact: true }).click();
  await clickMiddleBar(page, bar, "Control");
  await expect.poll(async () => (await drillState(page))[barId]?.length).toBe(1);
  await clickPlot(page, bar, 0.465);
  await expect(chips(page)).toHaveCount(1);
  const firstUrl = page.url();
  await page.getByLabel("Report library").click();
  await page.getByRole("button", { name: "New report" }).click();
  await expect(page.getByRole("heading", { name: "Add your data" })).toBeVisible();
  await expect(chips(page)).toHaveCount(0);
  expect(await filters(page)).toEqual({});
  expect(await drillState(page)).toEqual({});
  await expect(page.getByRole("button", { name: /Undo/ })).toBeDisabled();
  await page.keyboard.press("Control+z");
  await expect(page.getByRole("heading", { name: "Add your data" })).toBeVisible();
  await page.goto(firstUrl);
  await expect(bar.locator("canvas").first()).toBeVisible({ timeout: 20_000 });
  await expect(chips(page)).toHaveCount(0);
  expect(await drillState(page)).toEqual({});
  await expect(page.getByRole("button", { name: /Undo/ })).toBeDisabled();
  await page.keyboard.press("Control+z");
  await expect(bar.locator("canvas").first()).toBeVisible();
});
