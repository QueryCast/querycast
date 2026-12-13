import { expect, test, type Page } from "@playwright/test";

const historyLength = (page: Page) => page.evaluate(() => window.__qc.doc.getState().history.past.length);

const CSV = [
  "Region,Revenue,Margin",
  "North,1200,0.12",
  "South,800,0.30",
  "East,400,0.25",
  "West,1600,0.08",
].join("\n");

type SeriesOption = { type: string; yAxisIndex?: number; name?: string; markLine?: { data?: { yAxis?: number; label?: { formatter?: string } }[] } };
type ChartState = { series: SeriesOption[]; yAxis: { show?: boolean }[] };

async function chartState(page: Page): Promise<ChartState> {
  const state = await page.locator("[data-echarts]").first().evaluate((el) => {
    const option = (el as unknown as { __echarts?: { getOption(): ChartState | undefined } }).__echarts?.getOption();
    if (!option?.series) return null;
    return {
      series: option.series.map((s) => ({ type: s.type, yAxisIndex: s.yAxisIndex, name: s.name, markLine: s.markLine && { data: s.markLine.data } })),
      yAxis: option.yAxis.map((a) => ({ show: a.show })),
    };
  });
  return state ?? { series: [], yAxis: [] };
}

const seriesLayout = async (page: Page) => (await chartState(page)).series.filter((s) => s.type === "bar" || s.type === "line").map((s) => [s.type, s.yAxisIndex ?? 0]);

async function addComboChart(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "New report" }).click();
  await page.getByLabel("Choose CSV files").setInputFiles({ name: "regions.csv", mimeType: "text/csv", buffer: Buffer.from(CSV) });
  await expect(page.getByRole("combobox", { name: "Number format for Revenue", exact: true })).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "Done", exact: true }).click();

  await page.getByRole("button", { name: "Add", exact: true }).first().click();
  await page.getByRole("option", { name: /Combo chart/ }).click();
  await expect.poll(() => seriesLayout(page), { timeout: 20_000 }).toEqual([["bar", 0], ["line", 1]]);
}

test("combo chart: a metric moves to a line on the right axis, a constant reference line is drawn, and undo restores both", async ({ page }) => {
  await addComboChart(page);

  await page.getByRole("tab", { name: "Style" }).click();
  const metric2 = page.getByRole("group", { name: /^Metric 2:/ });
  await metric2.getByRole("radio", { name: "Bars" }).click();
  await metric2.getByRole("radio", { name: "Left" }).click();
  await expect.poll(() => seriesLayout(page)).toEqual([["bar", 0], ["bar", 0]]);
  await expect.poll(async () => (await chartState(page)).yAxis.map((a) => a.show)).toEqual([true, false]);

  const before = await historyLength(page);
  await metric2.getByRole("radio", { name: "Line" }).click();
  await metric2.getByRole("radio", { name: "Right" }).click();
  await expect.poll(() => seriesLayout(page)).toEqual([["bar", 0], ["line", 1]]);
  await expect.poll(async () => (await chartState(page)).yAxis.map((a) => a.show)).toEqual([true, true]);
  expect(await historyLength(page)).toBe(before + 2);
  await expect(metric2.getByRole("radio", { name: "Right" })).toHaveAttribute("aria-checked", "true");

  await page.getByRole("button", { name: "Add line", exact: true }).click();
  const line = page.getByRole("group", { name: "Line 1" });
  await line.getByRole("combobox", { name: "Line 1 type" }).click();
  await page.getByRole("listbox").getByRole("option", { name: "Constant" }).click();
  await line.getByLabel("Value").fill("abc");
  await expect(line.getByRole("alert")).toContainText("Enter a number");
  await line.getByLabel("Value").fill("1000");
  await line.getByLabel("Label").fill("Target");
  await expect(line.getByRole("alert")).toHaveCount(0);
  const markLine = async () => (await chartState(page)).series[0]?.markLine?.data?.[0];
  await expect.poll(markLine).toMatchObject({ yAxis: 1000, label: { formatter: "Target · 1,000" } });
  const saved = await page.evaluate(() => {
    const widget = window.__qc.doc.getState().report.pages[0]!.widgets.at(-1) as unknown as { style: Record<string, unknown> };
    return widget.style.referenceLines;
  });
  expect(saved).toEqual([{ kind: "constant", value: 1000, label: "Target", dashed: true }]);

  const undo = page.getByRole("button", { name: /^Undo/ });
  await undo.click();
  await expect.poll(markLine).toMatchObject({ yAxis: 1000, label: { formatter: "1,000" } });
  await undo.click();
  await undo.click();
  await expect.poll(markLine).toMatchObject({ label: { formatter: expect.stringMatching(/^Average · /) } });
  await undo.click();
  await expect.poll(markLine).toBeUndefined();
  await expect(page.getByRole("group", { name: "Line 1" })).toHaveCount(0);

  await undo.click();
  await undo.click();
  await expect.poll(() => seriesLayout(page)).toEqual([["bar", 0], ["bar", 0]]);
  await expect(metric2.getByRole("radio", { name: "Left" })).toHaveAttribute("aria-checked", "true");
  await expect(metric2.getByRole("radio", { name: "Bars" })).toHaveAttribute("aria-checked", "true");
});

test("reference lines: undoing a remove doesn't move a typed draft onto the restored line", async ({ page }) => {
  await addComboChart(page);
  await page.getByRole("tab", { name: "Style" }).click();
  for (const name of ["Line 1", "Line 2"]) {
    await page.getByRole("button", { name: "Add line", exact: true }).click();
    const card = page.getByRole("group", { name });
    await card.getByRole("combobox", { name: `${name} type` }).click();
    await page.getByRole("listbox").getByRole("option", { name: "Constant" }).click();
    await card.getByLabel("Label").fill(name === "Line 1" ? "Low" : "High");
  }
  await page.getByRole("button", { name: "Remove line 1" }).click();
  const first = page.getByRole("group", { name: "Line 1" });
  await expect(first.getByLabel("Label")).toHaveValue("High");
  await first.getByLabel("Value").fill("abc");
  await expect(first.getByRole("alert")).toContainText("Enter a number");
  await page.getByRole("button", { name: /^Undo/ }).click();
  await expect(first.getByLabel("Label")).toHaveValue("Low");
  await expect(first.getByLabel("Value")).toHaveValue("");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Line 2" }).getByLabel("Label")).toHaveValue("High");
});
