import { describe, expect, it } from "vitest";
import { themeById, themes } from "../../document/themes";
import type { DataWidget, Field } from "../../document/types";
import type { ChartRendererProps } from "../types";
import { mixColor } from "./color";
import { buildTreemapModel, prepareTreemapData } from "./treemap";

const category: Field = { id: "category", sourceName: "category", name: "Category", type: "text", role: "dimension" };
const product: Field = { id: "product", sourceName: "product", name: "Product", type: "text", role: "dimension" };
const revenue: Field = { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric" };

const oneLevel = {
  columns: ["d0", "m0"],
  rows: [
    ["Electronics", 400],
    ["Clothing", 200],
    ["Toys", 0],
    ["Returns", -50],
    ["Grocery", null],
  ],
};

const twoLevels = {
  columns: ["d0", "d1", "m0", "other"],
  rows: [
    ["Electronics", "Phones", 140, false],
    ["Electronics", "Laptops", 180, false],
    ["Electronics", null, 40, true],
    ["Clothing", "Women", 90, false],
    ["Clothing", "Men", -5, false],
  ],
};

function makeProps(overrides: Partial<ChartRendererProps> = {}, twoDims = false, style: DataWidget["style"] = {}): ChartRendererProps {
  const widget: DataWidget = {
    id: "t1",
    type: "treemap",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 12, h: 9 },
    query: {
      dimensions: twoDims ? [{ fieldId: "category" }, { fieldId: "product" }] : [{ fieldId: "category" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [],
    },
    style,
  };
  return {
    widget,
    result: twoDims ? twoLevels : oneLevel,
    dimensionFields: twoDims ? [category, product] : [category],
    metricFields: [revenue],
    metricLabels: ["Revenue"],
    theme: themeById("clean"),
    selectedValues: [],
    width: 480,
    height: 300,
    ...overrides,
  };
}

type Node = { name: string; value: number; itemStyle: { color: string }; children?: Node[] };
const seriesOf = (props: ChartRendererProps) =>
  (buildTreemapModel(props).option.series as Record<string, unknown>[])[0] as {
    type: string;
    nodeClick: unknown;
    roam: unknown;
    breadcrumb: { show: boolean };
    data: Node[];
    label: { show: boolean; formatter: (p: { name: string; value: number }) => string };
  };

describe("prepareTreemapData", () => {
  it("keeps one level in query order and skips sizes that are not positive", () => {
    const { groups, skipped } = prepareTreemapData(oneLevel, 1);
    expect(groups.map((g) => [g.raw, g.value])).toEqual([
      ["Electronics", 400],
      ["Clothing", 200],
    ]);
    expect(groups.every((g) => g.children.length === 0)).toBe(true);
    expect(skipped).toBe(3);
  });

  it("nests breakdown rows under their group, largest first and Others last, summing the group", () => {
    const { groups, skipped } = prepareTreemapData(twoLevels, 2);
    expect(groups.map((g) => [g.raw, g.value])).toEqual([
      ["Electronics", 360],
      ["Clothing", 90],
    ]);
    expect(groups[0]!.children).toEqual([
      { raw: "Laptops", value: 180, other: false },
      { raw: "Phones", value: 140, other: false },
      { raw: null, value: 40, other: true },
    ]);
    expect(skipped).toBe(1);
  });
});

describe("buildTreemapModel", () => {
  it("draws one tile per group with palette colours and no zoom or breadcrumb", () => {
    const series = seriesOf(makeProps());
    expect(series.type).toBe("treemap");
    expect(series.nodeClick).toBe(false);
    expect(series.roam).toBe(false);
    expect(series.breadcrumb.show).toBe(false);
    expect(series.data.map((n) => [n.name, n.value])).toEqual([
      ["Electronics", 400],
      ["Clothing", 200],
    ]);
    const palette = themeById("clean").palette;
    expect(series.data.map((n) => n.itemStyle.color)).toEqual([palette[0], palette[1]]);
  });

  it("notes the tiles it skipped", () => {
    expect(buildTreemapModel(makeProps()).note).toBe("3 tiles with a zero, negative or empty size not shown");
    expect(buildTreemapModel(makeProps({}, true)).note).toBe("1 tile with a zero, negative or empty size not shown");
    const clean = makeProps({ result: { columns: ["d0", "m0"], rows: [["A", 1]] } });
    expect(buildTreemapModel(clean).note).toBeNull();
  });

  it("nests subgroups, with Others in a muted colour", () => {
    const series = seriesOf(makeProps({}, true));
    const electronics = series.data[0]!;
    expect(electronics.children!.map((c) => c.name)).toEqual(["Laptops", "Phones", "Others"]);
    const others = electronics.children![2]!;
    expect(others.itemStyle.color).toBe(mixColor(themeById("clean").mutedText, themeById("clean").surface, 0.45));
  });

  it("maps clicks to the group, and right-clicks on a subgroup also to its value (not for Others)", () => {
    const model = buildTreemapModel(makeProps({}, true));
    const series = seriesOf(makeProps({}, true));
    const [electronics] = series.data;
    expect(model.hitTest?.({ dataIndex: 1, seriesIndex: 0, data: electronics })).toEqual({ category: "Electronics" });
    expect(model.hitTest?.({ dataIndex: 2, seriesIndex: 0, data: electronics!.children![0] })).toEqual({ category: "Electronics", breakdown: "Laptops" });
    expect(model.hitTest?.({ dataIndex: 4, seriesIndex: 0, data: electronics!.children![2] })).toEqual({ category: "Electronics" });
    expect(model.hitTest?.({ dataIndex: 0, seriesIndex: 0, data: { name: "" } })).toBeNull();
    expect(model.hitTest?.({ dataIndex: 0, seriesIndex: 0 })).toBeNull();
  });

  it("dims groups that are not selected, with their subgroups", () => {
    const theme = themeById("clean");
    const series = seriesOf(makeProps({ selectedValues: ["Electronics"] }, true));
    expect(series.data[0]!.itemStyle.color).toBe(theme.palette[0]);
    expect(series.data[1]!.itemStyle.color).not.toBe(theme.palette[1]);
    expect(series.data[1]!.children![0]!.itemStyle.color).toBe(mixColor(theme.palette[1]!, theme.surface, 0.75));
  });

  it("adds the value to labels only with data labels on, and drops labels on tiny cards", () => {
    expect(seriesOf(makeProps()).label.formatter({ name: "Electronics", value: 400 })).toBe("Electronics");
    expect(seriesOf(makeProps({}, false, { showLabels: true })).label.formatter({ name: "Electronics", value: 4000 })).toBe("Electronics\n{value|4K}");
    expect(seriesOf(makeProps({ width: 100, height: 60 })).label.show).toBe(false);
  });

  it("is empty without rows or when no size is positive", () => {
    expect(buildTreemapModel(makeProps({ result: { columns: ["d0", "m0"], rows: [] } })).empty).toBe(true);
    expect(buildTreemapModel(makeProps({ result: { columns: ["d0", "m0"], rows: [["A", -1]] } })).empty).toBe(true);
  });

  it("tooltip shows the path, value and shares, HTML-escaped", () => {
    const props = makeProps({}, true);
    const tooltip = buildTreemapModel(props).option.tooltip as { formatter: (p: unknown) => string };
    const laptops = seriesOf(props).data[0]!.children![0];
    const html = tooltip.formatter({ data: laptops, color: "#000" });
    expect(html).toContain("Electronics › Laptops");
    expect(html).toContain("% of Electronics");
    expect(html).toContain("50%");
    expect(html).toContain("% of total");
    const escaped = makeProps({ result: { columns: ["d0", "m0"], rows: [["<i>x</i>", 3]] } });
    const node = seriesOf(escaped).data[0];
    expect((buildTreemapModel(escaped).option.tooltip as { formatter: (p: unknown) => string }).formatter({ data: node })).toContain("&lt;i&gt;x&lt;/i&gt;");
  });

  it("builds in every built-in theme", () => {
    for (const theme of themes) expect(buildTreemapModel(makeProps({ theme }, true)).empty).toBeFalsy();
  });
});
