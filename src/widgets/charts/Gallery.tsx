import { useEffect, useState, type ReactNode } from "react";
import { themes } from "../../document/themes";
import type { Field, ScalarValue, Theme, DataWidget } from "../../document/types";
import type { QueryResult } from "../../query/result";
import { BarRenderer } from "./BarRenderer";
import { LineRenderer } from "./LineRenderer";
import { PieRenderer } from "./PieRenderer";
import { ScorecardRenderer } from "./ScorecardRenderer";
import { TableRenderer } from "./TableRenderer";

const regionField: Field = {
  id: "region",
  sourceName: "region",
  name: "Region",
  type: "text",
  role: "dimension",
};

const categoryField: Field = {
  id: "category",
  sourceName: "category",
  name: "Product Category",
  type: "text",
  role: "dimension",
};

const dateField: Field = {
  id: "order_date",
  sourceName: "order_date",
  name: "Order Date",
  type: "date",
  role: "dimension",
};

const activeField: Field = {
  id: "is_enterprise",
  sourceName: "is_enterprise",
  name: "Enterprise",
  type: "boolean",
  role: "dimension",
};

const revenueField: Field = {
  id: "revenue",
  sourceName: "revenue",
  name: "Revenue",
  type: "number",
  role: "metric",
};

const profitField: Field = {
  id: "profit",
  sourceName: "profit",
  name: "Profit",
  type: "number",
  role: "metric",
};

const marginField: Field = {
  id: "margin",
  sourceName: "margin",
  name: "Gross Margin",
  type: "number",
  role: "metric",
};

const countryField: Field = {
  id: "country",
  sourceName: "country",
  name: "country",
  type: "text",
  role: "dimension",
};

const unitsField: Field = {
  id: "units",
  sourceName: "units",
  name: "units",
  type: "number",
  role: "metric",
};

const rawRevenueField: Field = {
  id: "raw_revenue",
  sourceName: "revenue",
  name: "revenue",
  type: "number",
  role: "metric",
};

function makeWidget(partial: Partial<DataWidget> & Pick<DataWidget, "id" | "type" | "query">): DataWidget {
  return {
    dataSourceId: "demo",
    layout: { x: 0, y: 0, w: 12, h: 6 },
    style: {},
    ...partial,
  };
}

const scorecardRevResult: QueryResult = { columns: ["m0"], rows: [[4829450.75]] };
const scorecardMarginResult: QueryResult = { columns: ["m0"], rows: [[0.342]] };
const scorecardCountResult: QueryResult = { columns: ["m0"], rows: [[128450]] };
const scorecardLongAutoResult: QueryResult = { columns: ["m0"], rows: [[61618512.1]] };
const scorecardHugeAutoResult: QueryResult = { columns: ["m0"], rows: [[98765432109.45]] };
const scorecardUnitsResult: QueryResult = { columns: ["m0"], rows: [[360733]] };

const line36MonthResult: QueryResult = {
  columns: ["d0", "m0"],
  rows: Array.from({ length: 36 }, (_, i) => {
    const year = 2022 + Math.floor(i / 12);
    const month = String((i % 12) + 1).padStart(2, "0");
    const val = Math.round(9200 + Math.sin(i * 0.65) * 900 + i * 35 + ((i * 313) % 700));
    return [`${year}-${month}-01`, val];
  }),
};

const compactTableResult: QueryResult = {
  columns: ["d0", "d1", "m0", "m1"],
  rows: [
    ["APAC", "India", 20804, 3522941.2],
    ["APAC", "South Korea", 20557, 3482254.8],
    ["Americas", "Chile", 20456, 3622849.1],
    ["Americas", "Brazil", 20411, 3474832.4],
    ["APAC", "Singapore", 20388, 3480371.9],
    ["Americas", "Canada", 20314, 3509551.3],
    ["Americas", "Argentina", 20106, 3477810.6],
    ["APAC", "Australia", 19940, 3585742.0],
  ],
};

const narrow5ColTableResult: QueryResult = {
  columns: ["d0", "d1", "d2", "m0", "m1"],
  rows: [
    ["APAC", "India", "Cloud Infrastructure", 20804, 3522941.2],
    ["APAC", "South Korea", "Analytics Suite", 20557, 3482254.8],
    ["Americas", "Chile", "Enterprise Security", 20456, 3622849.1],
    ["Americas", "Brazil", "Data Pipelines", 20411, 3474832.4],
    ["EMEA", "United Kingdom", "Developer Tools", 20388, 3480371.9],
    ["EMEA", "Germany", "Managed Storage", 20314, 3509551.3],
    ["Americas", "Argentina", "AI Copilots", 20106, 3477810.6],
    ["APAC", "Australia", "Observability", 19940, 3585742.0],
  ],
};

const barRegionResult: QueryResult = {
  columns: ["d0", "m0", "m1"],
  rows: [
    ["North America", 1420000, 485000],
    ["Western Europe", 1185000, 392000],
    ["Asia Pacific", 940000, 310000],
    ["Latin America & Caribbean", 615000, 178000],
    ["Middle East & Africa", 412000, 118000],
    ["Nordics", 257450, 96000],
  ],
};

const barShort4Result: QueryResult = {
  columns: ["d0", "m0"],
  rows: [
    ["Office", 24800000],
    ["Home", 15200000],
    ["Outdoor", 13900000],
    ["Electronics", 7718512],
  ],
};

const barLongWord4Result: QueryResult = {
  columns: ["d0", "m0"],
  rows: [
    ["Office", 24800000],
    ["Home", 15200000],
    ["Telecommunications", 13900000],
    ["Electronics & Accessories", 9718512],
  ],
};

const bar12CategoriesResult: QueryResult = {
  columns: ["d0", "m0"],
  rows: [
    ["Electronics", 1840000],
    ["Furniture", 1620000],
    ["Appliances", 1480000],
    ["Clothing", 1350000],
    ["Footwear", 1210000],
    ["Accessories", 1080000],
    ["Sporting Goods", 960000],
    ["Office Supplies", 890000],
    ["Home Decor", 780000],
    ["Garden Tools", 650000],
    ["Automotive", 540000],
    ["Pet Supplies", 420000],
  ],
};

const bar40CategoriesResult: QueryResult = {
  columns: ["d0", "m0"],
  rows: Array.from({ length: 40 }, (_, i) => [
    `Category ${String(i + 1).padStart(2, "0")}`,
    Math.round(950000 - i * 19500 + ((i * 137) % 120000)),
  ]),
};

const barHorizLongLabelsResult: QueryResult = {
  columns: ["d0", "m0"],
  rows: [
    ["Enterprise Cloud Infrastructure & Managed Hosting", 4820000],
    ["Global Supply Chain Analytics & Forecasting", 3940000],
    ["International Telecommunications & Networking", 3210000],
    ["Customer Experience & Omnichannel Support", 2680000],
    ["Automated Financial Compliance & Auditing", 1950000],
    ["Self-Serve Retail Marketplace", 1420000],
  ],
};

const lineMonthResult: QueryResult = {
  columns: ["d0", "m0", "m1"],
  rows: [
    ["2024-01-01", 312000, 98000],
    ["2024-02-01", 345000, 112000],
    ["2024-03-01", 389000, 128000],
    ["2024-04-01", 364000, 119000],
    ["2024-05-01", 418000, 141000],
    ["2024-06-01", 456000, 158000],
    ["2024-07-01", 439000, 149000],
    ["2024-08-01", 472000, 162000],
    ["2024-09-01", 510000, 176000],
    ["2024-10-01", 495000, 171000],
    ["2024-11-01", 548000, 194000],
    ["2024-12-01", 612000, 224000],
  ],
};

const pieChannelsResult: QueryResult = {
  columns: ["d0", "m0"],
  rows: [
    ["Marketplace", 15800000],
    ["Partner", 13200000],
    ["Retail", 12100000],
    ["Wholesale", 10900000],
    ["Online", 9618512.1],
  ],
};

const pieLongLabelsResult: QueryResult = {
  columns: ["d0", "m0"],
  rows: [
    ["Enterprise Direct Sales", 18400000],
    ["Global Marketplace Partners", 14200000],
    ["Regional Distribution", 11800000],
    ["Self-Serve Online Store", 9600000],
    ["Value-Added Resellers", 7618512.1],
  ],
};

const pieCategoriesResult: QueryResult = {
  columns: ["d0", "m0"],
  rows: [
    ["Cloud Infrastructure", 1180000],
    ["Analytics Suite", 840000],
    ["Data Pipelines", 620000],
    ["Enterprise Security", 510000],
    ["Developer Tools", 430000],
    ["AI Copilots", 385000],
    ["Managed Storage", 290000],
    ["Edge Networking", 215000],
    ["Observability", 165000],
    ["Compliance Audit", 122000],
    ["Legacy Connectors", 74000],
    ["Training & Certs", 48000],
    ["Hardware Keys", 29000],
    ["Misc Services", 18000],
  ],
};

function generateTableRows(count: number): QueryResult {
  const regions = [
    "North America",
    "Western Europe",
    "Asia Pacific",
    "Latin America & Caribbean",
    "Middle East & Africa",
    "Nordics",
  ];
  const categories = [
    "Cloud Infrastructure",
    "Analytics Suite",
    "Data Pipelines",
    "Enterprise Security",
    "Developer Tools",
    "AI Copilots",
  ];
  const rows: unknown[][] = new Array(count);
  for (let i = 0; i < count; i++) {
    const month = String((i % 12) + 1).padStart(2, "0");
    const day = String((i % 28) + 1).padStart(2, "0");
    const rev = Math.round(((i * 7919) % 145000) + 2400);
    const profit = Math.round(rev * (0.22 + ((i * 13) % 25) / 100));
    rows[i] = [
      i % 47 === 0 ? null : regions[i % regions.length]!,
      categories[(i * 3) % categories.length]!,
      `2024-${month}-${day}`,
      i % 3 !== 0,
      rev,
      profit,
    ];
  }
  return { columns: ["d0", "d1", "d2", "d3", "m0", "m1"], rows };
}

function Card({
  theme,
  title,
  subtitle,
  padX = 0,
  testId,
  children,
}: {
  theme: Theme;
  title: string;
  subtitle?: string;
  padX?: number;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-gallery-card={testId}
      style={{
        backgroundColor: theme.surface,
        border: `1px solid ${theme.border}`,
        borderRadius: theme.radius,
        fontFamily: theme.fontFamily,
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
      }}
    >
      <div
        style={{
          padding: "10px 14px 4px",
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <span style={{ fontSize: 13, fontWeight: 600, color: theme.text }}>{title}</span>
        {subtitle && <span style={{ fontSize: 11, color: theme.mutedText }}>{subtitle}</span>}
      </div>
      <div style={padX > 0 ? { padding: `0 ${padX}px` } : undefined}>{children}</div>
    </div>
  );
}

type ContextMenuRecord = {
  source: string;
  value: ScalarValue;
  clientX: number;
  clientY: number;
};

function ThemeShowcase({
  theme,
  tableResult,
  initialSelected = [],
  enableContextMenu = true,
  onContextMenuRecord,
}: {
  theme: Theme;
  tableResult: QueryResult;
  initialSelected?: ScalarValue[];
  enableContextMenu?: boolean;
  onContextMenuRecord?: (rec: ContextMenuRecord) => void;
}) {
  const [selectedRegions, setSelectedRegions] = useState<ScalarValue[]>(initialSelected);
  const [selectedMonths, setSelectedMonths] = useState<ScalarValue[]>(["2024-09-01"]);
  const [selectedCats, setSelectedCats] = useState<ScalarValue[]>(
    initialSelected.length > 0 ? ["Analytics Suite"] : [],
  );
  const [selected36Months, setSelected36Months] = useState<ScalarValue[]>(
    initialSelected.length > 0 ? ["2024-06-01"] : [],
  );
  const [selectedCompactRegions, setSelectedCompactRegions] = useState<ScalarValue[]>(
    initialSelected.length > 0 ? ["APAC"] : [],
  );

  const toggle = (setter: React.Dispatch<React.SetStateAction<ScalarValue[]>>) =>
      (val: ScalarValue, additive: boolean) => {
        setter((prev) => {
          const exists = prev.includes(val);
          if (additive) return exists ? prev.filter((v) => v !== val) : [...prev, val];
          return exists && prev.length === 1 ? [] : [val];
        });
      };

  const onRegionClick = toggle(setSelectedRegions);
  const onMonthClick = toggle(setSelectedMonths);
  const onCatClick = toggle(setSelectedCats);
  const on36MonthClick = toggle(setSelected36Months);
  const onCompactRegionClick = toggle(setSelectedCompactRegions);

  const makeCtxHandler = (source: string) =>
      enableContextMenu && onContextMenuRecord
        ? (value: ScalarValue, clientX: number, clientY: number) =>
            onContextMenuRecord({ source, value, clientX, clientY })
        : undefined;

  const onBarCtx = makeCtxHandler("bar");
  const onLineCtx = makeCtxHandler("line");
  const onLine36Ctx = makeCtxHandler("line36");
  const onPieCtx = makeCtxHandler("pie");
  const onTableCtx = makeCtxHandler("table");

  const wScoreRev = makeWidget({
        id: "sc-rev",
        type: "scorecard",
        query: {
          dimensions: [],
          metrics: [{ fieldId: "revenue", agg: "sum" }],
          filters: [],
          sort: [],
        },
        style: { numberFormat: "currency" },
      });

  const wScoreMargin = makeWidget({
        id: "sc-margin",
        type: "scorecard",
        query: {
          dimensions: [],
          metrics: [{ fieldId: "margin", agg: "avg" }],
          filters: [],
          sort: [],
        },
        style: { numberFormat: "percent", color: theme.accent },
      });

  const wScoreCount = makeWidget({
        id: "sc-count",
        type: "scorecard",
        query: {
          dimensions: [],
          metrics: [{ fieldId: "*", agg: "count" }],
          filters: [],
          sort: [],
        },
        style: { numberFormat: "compact" },
      });

  const wBarGrouped = makeWidget({
        id: "bar-grouped",
        type: "bar",
        query: {
          dimensions: [{ fieldId: "region" }],
          metrics: [
            { fieldId: "revenue", agg: "sum" },
            { fieldId: "profit", agg: "sum" },
          ],
          filters: [],
          sort: [],
        },
        style: { numberFormat: "currency", showLegend: true },
      });

  const wBarHorizStacked = makeWidget({
        id: "bar-h-stacked",
        type: "bar",
        query: {
          dimensions: [{ fieldId: "region" }],
          metrics: [
            { fieldId: "revenue", agg: "sum" },
            { fieldId: "profit", agg: "sum" },
          ],
          filters: [],
          sort: [],
        },
        style: {
          horizontal: true,
          stacked: true,
          showLegend: true,
          showLabels: true,
          numberFormat: "compact",
        },
      });

  const wLineArea = makeWidget({
        id: "line-area",
        type: "line",
        query: {
          dimensions: [{ fieldId: "order_date", granularity: "month" }],
          metrics: [
            { fieldId: "revenue", agg: "sum" },
            { fieldId: "profit", agg: "sum" },
          ],
          filters: [],
          sort: [],
        },
        style: { smooth: true, area: true, showLegend: true, numberFormat: "currency" },
      });

  const wPieDonut = makeWidget({
        id: "pie-donut",
        type: "pie",
        query: {
          dimensions: [{ fieldId: "category" }],
          metrics: [{ fieldId: "revenue", agg: "sum" }],
          filters: [],
          sort: [],
        },
        style: { donut: true, showLegend: true, numberFormat: "currency" },
      });

  const wTable = makeWidget({
        id: "table-10k",
        type: "table",
        query: {
          dimensions: [
            { fieldId: "region" },
            { fieldId: "category" },
            { fieldId: "order_date", granularity: "day" },
            { fieldId: "is_enterprise" },
          ],
          metrics: [
            { fieldId: "revenue", agg: "sum" },
            { fieldId: "profit", agg: "sum" },
          ],
          filters: [],
          sort: [],
        },
        style: { numberFormat: "currency" },
      });

  const wScoreLongAuto = makeWidget({
        id: "sc-long-auto",
        type: "scorecard",
        query: {
          dimensions: [],
          metrics: [{ fieldId: "raw_revenue", agg: "sum" }],
          filters: [],
          sort: [],
        },
        style: { numberFormat: "auto" },
      });

  const wScoreUnits = makeWidget({
        id: "sc-units",
        type: "scorecard",
        query: {
          dimensions: [],
          metrics: [{ fieldId: "units", agg: "sum" }],
          filters: [],
          sort: [],
        },
        style: { numberFormat: "auto" },
      });

  const wScoreLongCurrency = makeWidget({
        id: "sc-long-currency",
        type: "scorecard",
        query: {
          dimensions: [],
          metrics: [{ fieldId: "raw_revenue", agg: "sum" }],
          filters: [],
          sort: [],
        },
        style: { numberFormat: "currency" },
      });

  const wLine36 = makeWidget({
        id: "line-36m",
        type: "line",
        query: {
          dimensions: [{ fieldId: "order_date", granularity: "month" }],
          metrics: [{ fieldId: "units", agg: "sum" }],
          filters: [],
          sort: [],
        },
        style: { numberFormat: "auto" },
      });

  const wTableCompact4 = makeWidget({
        id: "table-compact-4",
        type: "table",
        query: {
          dimensions: [{ fieldId: "region" }, { fieldId: "country" }],
          metrics: [
            { fieldId: "units", agg: "sum" },
            { fieldId: "raw_revenue", agg: "sum" },
          ],
          filters: [],
          sort: [],
        },
        style: { numberFormat: "auto" },
      });

  const wBarCategorySingle = makeWidget({
        id: "bar-cat-single",
        type: "bar",
        query: {
          dimensions: [{ fieldId: "category" }],
          metrics: [{ fieldId: "revenue", agg: "sum" }],
          filters: [],
          sort: [],
        },
        style: { numberFormat: "currency" },
      });

  const wBarCategoryHoriz = makeWidget({
        id: "bar-cat-horiz",
        type: "bar",
        query: {
          dimensions: [{ fieldId: "category" }],
          metrics: [{ fieldId: "revenue", agg: "sum" }],
          filters: [],
          sort: [],
        },
        style: { horizontal: true, numberFormat: "currency" },
      });

  const wTableNarrow5 = makeWidget({
        id: "table-narrow-5",
        type: "table",
        query: {
          dimensions: [
            { fieldId: "region" },
            { fieldId: "country" },
            { fieldId: "category" },
          ],
          metrics: [
            { fieldId: "units", agg: "sum" },
            { fieldId: "raw_revenue", agg: "sum" },
          ],
          filters: [],
          sort: [],
        },
        style: { numberFormat: "auto" },
      });

  return (
    <section
      data-theme-section={theme.id}
      style={{
        backgroundColor: theme.background,
        color: theme.text,
        fontFamily: theme.fontFamily,
        padding: 20,
        borderRadius: 12,
        border: `1px solid ${theme.border}`,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: 14,
        }}
      >
        <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{theme.name} Theme</h2>
        <div style={{ display: "flex", gap: 6 }}>
          {theme.palette.slice(0, 6).map((c) => (
            <span
              key={c}
              style={{
                width: 12,
                height: 12,
                borderRadius: 999,
                backgroundColor: c,
                display: "inline-block",
              }}
            />
          ))}
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(3, 320px)",
          gap: 14,
          marginBottom: 14,
        }}
      >
        <Card theme={theme} title="Total Revenue" subtitle="Currency" padX={14} testId="sc-rev">
          <ScorecardRenderer
            widget={wScoreRev}
            result={scorecardRevResult}
            dimensionFields={[]}
            metricFields={[revenueField]}
            metricLabels={["Revenue"]}
            theme={theme}
            selectedValues={[]}
            width={290}
            height={104}
          />
        </Card>
        <Card theme={theme} title="Average Gross Margin" subtitle="Percent · Accent" padX={14} testId="sc-margin">
          <ScorecardRenderer
            widget={wScoreMargin}
            result={scorecardMarginResult}
            dimensionFields={[]}
            metricFields={[marginField]}
            metricLabels={["Avg Gross Margin"]}
            theme={theme}
            selectedValues={[]}
            width={290}
            height={104}
          />
        </Card>
        <Card theme={theme} title="Total Orders" subtitle="Compact" padX={14} testId="sc-count">
          <ScorecardRenderer
            widget={wScoreCount}
            result={scorecardCountResult}
            dimensionFields={[]}
            metricFields={[null]}
            metricLabels={["Record count"]}
            theme={theme}
            selectedValues={[]}
            width={290}
            height={104}
          />
        </Card>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "488px 488px",
          gap: 14,
          marginBottom: 14,
        }}
      >
        <Card
          theme={theme}
          title="Revenue & Profit by Region"
          subtitle={
            selectedRegions.length > 0
              ? `Selected: ${selectedRegions.join(", ")}`
              : "Click a bar to filter"
          }
          testId="bar-grouped"
        >
          <BarRenderer
            widget={wBarGrouped}
            result={barRegionResult}
            dimensionFields={[regionField]}
            metricFields={[revenueField, profitField]}
            metricLabels={["Revenue", "Profit"]}
            theme={theme}
            selectedValues={selectedRegions}
            onElementClick={onRegionClick}
            onElementContextMenu={onBarCtx}
            width={486}
            height={270}
          />
        </Card>
        <Card theme={theme} title="Regional Mix (Horizontal Stacked)" subtitle="With labels" testId="bar-h-stacked">
          <BarRenderer
            widget={wBarHorizStacked}
            result={barRegionResult}
            dimensionFields={[regionField]}
            metricFields={[revenueField, profitField]}
            metricLabels={["Revenue", "Profit"]}
            theme={theme}
            selectedValues={selectedRegions}
            onElementClick={onRegionClick}
            onElementContextMenu={onBarCtx}
            width={486}
            height={270}
          />
        </Card>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "520px 456px",
          gap: 14,
          marginBottom: 14,
        }}
      >
        <Card
          theme={theme}
          title="Monthly Revenue Trend"
          subtitle={
            selectedMonths.length > 0
              ? `Selected: ${selectedMonths.join(", ")}`
              : "Click plot area to filter"
          }
          testId="line-area"
        >
          <LineRenderer
            widget={wLineArea}
            result={lineMonthResult}
            dimensionFields={[dateField]}
            metricFields={[revenueField, profitField]}
            metricLabels={["Revenue", "Profit"]}
            theme={theme}
            selectedValues={selectedMonths}
            onElementClick={onMonthClick}
            onElementContextMenu={onLineCtx}
            width={518}
            height={270}
          />
        </Card>
        <Card theme={theme} title="Revenue by Category (Donut)" subtitle="14 categories -> Top 10 + Other" testId="pie-donut">
          <PieRenderer
            widget={wPieDonut}
            result={pieCategoriesResult}
            dimensionFields={[categoryField]}
            metricFields={[revenueField]}
            metricLabels={["Revenue"]}
            theme={theme}
            selectedValues={selectedCats}
            onElementClick={onCatClick}
            onElementContextMenu={onPieCtx}
            width={454}
            height={270}
          />
        </Card>
      </div>

      <div style={{ width: 990, marginBottom: 14 }}>
        <Card
          theme={theme}
          title="Transactions Breakdown"
          subtitle={`${tableResult.rows.length.toLocaleString()} virtualised rows · Click header to sort · Click row to filter`}
          testId="table-10k"
        >
          <TableRenderer
            widget={wTable}
            result={tableResult}
            dimensionFields={[regionField, categoryField, dateField, activeField]}
            metricFields={[revenueField, profitField]}
            metricLabels={["Revenue", "Profit"]}
            theme={theme}
            selectedValues={selectedRegions}
            onElementClick={onRegionClick}
            onElementContextMenu={onTableCtx}
            width={988}
            height={260}
          />
        </Card>
      </div>

      <div data-stress-row={theme.id}>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "180px 180px 168px 148px 250px",
            gap: 14,
            marginBottom: 14,
          }}
        >
          <Card theme={theme} title="Long Auto (180px)" subtitle="61.6M" padX={14}>
            <ScorecardRenderer
              widget={wScoreLongAuto}
              result={scorecardLongAutoResult}
              dimensionFields={[]}
              metricFields={[rawRevenueField]}
              metricLabels={["revenue"]}
              theme={theme}
              selectedValues={[]}
              width={150}
              height={88}
            />
          </Card>
          <Card theme={theme} title="Units (180px)" subtitle="Aligned" padX={14}>
            <ScorecardRenderer
              widget={wScoreUnits}
              result={scorecardUnitsResult}
              dimensionFields={[]}
              metricFields={[unitsField]}
              metricLabels={["units"]}
              theme={theme}
              selectedValues={[]}
              width={150}
              height={88}
            />
          </Card>
          <Card theme={theme} title="Huge Auto (168px)" subtitle="Compact" padX={14}>
            <ScorecardRenderer
              widget={wScoreLongAuto}
              result={scorecardHugeAutoResult}
              dimensionFields={[]}
              metricFields={[rawRevenueField]}
              metricLabels={["revenue"]}
              theme={theme}
              selectedValues={[]}
              width={138}
              height={88}
            />
          </Card>
          <Card theme={theme} title="Total revenue" padX={14} testId="sc-narrow-currency">
            <ScorecardRenderer
              widget={wScoreLongCurrency}
              result={scorecardLongAutoResult}
              dimensionFields={[]}
              metricFields={[rawRevenueField]}
              metricLabels={["revenue"]}
              theme={theme}
              selectedValues={[]}
              width={118}
              height={68}
            />
          </Card>
          <Card theme={theme} title="Total revenue" subtitle="Desktop 250px" padX={14} testId="sc-desktop-currency">
            <ScorecardRenderer
              widget={wScoreLongCurrency}
              result={scorecardLongAutoResult}
              dimensionFields={[]}
              metricFields={[rawRevenueField]}
              metricLabels={["revenue"]}
              theme={theme}
              selectedValues={[]}
              width={220}
              height={68}
            />
          </Card>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "285px 395px 282px",
            gap: 14,
            marginBottom: 14,
          }}
        >
          <Card theme={theme} title="Revenue by channel" subtitle="285×230 (bottom wrap)" testId="pie-editor-285">
            <PieRenderer
              widget={wPieDonut}
              result={pieChannelsResult}
              dimensionFields={[categoryField]}
              metricFields={[revenueField]}
              metricLabels={["Revenue"]}
              theme={theme}
              selectedValues={selectedCats}
              onElementClick={onCatClick}
              onElementContextMenu={onPieCtx}
              width={283}
              height={230}
            />
          </Card>
          <Card theme={theme} title="Revenue by channel" subtitle="395×235 (right legend)" testId="pie-view-395">
            <PieRenderer
              widget={wPieDonut}
              result={pieChannelsResult}
              dimensionFields={[categoryField]}
              metricFields={[revenueField]}
              metricLabels={["Revenue"]}
              theme={theme}
              selectedValues={selectedCats}
              onElementClick={onCatClick}
              onElementContextMenu={onPieCtx}
              width={393}
              height={235}
            />
          </Card>
          <Card theme={theme} title="Long channel labels" subtitle="282×240 (>16ch)" testId="pie-long-282">
            <PieRenderer
              widget={wPieDonut}
              result={pieLongLabelsResult}
              dimensionFields={[categoryField]}
              metricFields={[revenueField]}
              metricLabels={["Revenue"]}
              theme={theme}
              selectedValues={selectedCats}
              onElementClick={onCatClick}
              onElementContextMenu={onPieCtx}
              width={280}
              height={240}
            />
          </Card>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "496px 464px",
            gap: 14,
            marginBottom: 14,
          }}
        >
          <Card
            theme={theme}
            title="36-Month Trend (Jan '22 – Dec '24)"
            subtitle={
              selected36Months.length > 0
                ? `Selected: ${selected36Months.join(", ")}`
                : "Right-edge label"
            }
            testId="line-36m"
          >
            <LineRenderer
              widget={wLine36}
              result={line36MonthResult}
              dimensionFields={[dateField]}
              metricFields={[unitsField]}
              metricLabels={["units"]}
              theme={theme}
              selectedValues={selected36Months}
              onElementClick={on36MonthClick}
              onElementContextMenu={onLine36Ctx}
              width={494}
              height={240}
            />
          </Card>
          <Card
            theme={theme}
            title="4-Col Dashboard Table (464×235)"
            subtitle={
              selectedCompactRegions.length > 0
                ? `Selected: ${selectedCompactRegions.join(", ")}`
                : "Bottom bar never clipped"
            }
            testId="table-dashboard-235"
          >
            <TableRenderer
              widget={wTableCompact4}
              result={compactTableResult}
              dimensionFields={[regionField, countryField]}
              metricFields={[unitsField, rawRevenueField]}
              metricLabels={["units", "revenue"]}
              theme={theme}
              selectedValues={selectedCompactRegions}
              onElementClick={onCompactRegionClick}
              onElementContextMenu={onTableCtx}
              width={462}
              height={235}
            />
          </Card>
        </div>

        <div style={{ width: 360, marginBottom: 14 }}>
          <Card
            theme={theme}
            title="Narrow 5-Col Table (360px)"
            subtitle="Horizontal scroll + sticky col 1"
            testId="table-narrow-5"
          >
            <TableRenderer
              widget={wTableNarrow5}
              result={narrow5ColTableResult}
              dimensionFields={[regionField, countryField, categoryField]}
              metricFields={[unitsField, rawRevenueField]}
              metricLabels={["units", "revenue"]}
              theme={theme}
              selectedValues={selectedCompactRegions}
              onElementClick={onCompactRegionClick}
              onElementContextMenu={onTableCtx}
              width={358}
              height={240}
            />
          </Card>
        </div>
      </div>

      <div data-bar-labels-section={theme.id} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <h3 style={{ margin: "6px 0 0", fontSize: 13, fontWeight: 700, color: theme.mutedText }}>
          Bar Category Axis Labels (300px / 460px / 800px)
        </h3>
        {(
          [
            {
              key: "short4",
              label: "4 Short Categories",
              result: barShort4Result,
              widget: wBarCategorySingle,
            },
            {
              key: "long4",
              label: "4 Categories (Long Word + Multi-Word)",
              result: barLongWord4Result,
              widget: wBarCategorySingle,
            },
            {
              key: "cat12",
              label: "12 Categories",
              result: bar12CategoriesResult,
              widget: wBarCategorySingle,
            },
            {
              key: "cat40",
              label: "40 Categories",
              result: bar40CategoriesResult,
              widget: wBarCategorySingle,
            },
            {
              key: "horiz-long",
              label: "Horizontal Bar (Long Labels)",
              result: barHorizLongLabelsResult,
              widget: wBarCategoryHoriz,
            },
          ] as const
        ).map((group) => (
          <div
            key={group.key}
            data-bar-label-group={group.key}
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
          >
            <div style={{ display: "grid", gridTemplateColumns: "302px 462px", gap: 14 }}>
              <Card
                theme={theme}
                title={group.label}
                subtitle="300×240"
                testId={`bar-lbl-${group.key}-300`}
              >
                <BarRenderer
                  widget={group.widget}
                  result={group.result}
                  dimensionFields={[categoryField]}
                  metricFields={[revenueField]}
                  metricLabels={["Revenue"]}
                  theme={theme}
                  selectedValues={selectedCats}
                  onElementClick={onCatClick}
                  onElementContextMenu={onBarCtx}
                  width={300}
                  height={240}
                />
              </Card>
              <Card
                theme={theme}
                title={group.label}
                subtitle="460×240"
                testId={`bar-lbl-${group.key}-460`}
              >
                <BarRenderer
                  widget={group.widget}
                  result={group.result}
                  dimensionFields={[categoryField]}
                  metricFields={[revenueField]}
                  metricLabels={["Revenue"]}
                  theme={theme}
                  selectedValues={selectedCats}
                  onElementClick={onCatClick}
                  onElementContextMenu={onBarCtx}
                  width={460}
                  height={240}
                />
              </Card>
            </div>
            <div style={{ width: 802 }}>
              <Card
                theme={theme}
                title={group.label}
                subtitle="800×240"
                testId={`bar-lbl-${group.key}-800`}
              >
                <BarRenderer
                  widget={group.widget}
                  result={group.result}
                  dimensionFields={[categoryField]}
                  metricFields={[revenueField]}
                  metricLabels={["Revenue"]}
                  theme={theme}
                  selectedValues={selectedCats}
                  onElementClick={onCatClick}
                  onElementContextMenu={onBarCtx}
                  width={800}
                  height={240}
                />
              </Card>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function readInitialGalleryState(): {
  themeId: string;
  showAll: boolean;
  selectDemo: boolean;
  enableContextMenu: boolean;
} {
  const hash = typeof window !== "undefined" ? window.location.hash : "";
  const queryIdx = hash.indexOf("?");
  if (queryIdx < 0) {
    return { themeId: themes[0]!.id, showAll: false, selectDemo: false, enableContextMenu: true };
  }
  const params = new URLSearchParams(hash.slice(queryIdx + 1));
  const showAll = params.get("all") === "1";
  const selectDemo = params.get("select") === "1";
  const enableContextMenu = params.get("ctx") !== "0";
  const requested = params.get("theme");
  const valid = themes.find((t) => t.id === requested);
  return { themeId: valid ? valid.id : themes[0]!.id, showAll, selectDemo, enableContextMenu };
}

// Dev-only, mounted for `#gallery` (supports `?theme=<id>`, `?all=1`, `?ctx=0`).
export function GalleryRoot() {
  const initial = readInitialGalleryState();
  const [activeThemeId, setActiveThemeId] = useState(initial.themeId);
  const [showAll, setShowAll] = useState(initial.showAll);
  const [selectDemo, setSelectDemo] = useState(initial.selectDemo);
  const [enableContextMenu, setEnableContextMenu] = useState(initial.enableContextMenu);
  const [lastContextMenu, setLastContextMenu] = useState<ContextMenuRecord | null>(null);

  useEffect(() => {
    const onHash = () => {
      const next = readInitialGalleryState();
      setActiveThemeId(next.themeId);
      setShowAll(next.showAll);
      setSelectDemo(next.selectDemo);
      setEnableContextMenu(next.enableContextMenu);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const tableResult = generateTableRows(10_000);
  const activeTheme = themes.find((t) => t.id === activeThemeId) ?? themes[0]!;

  return (
    <div style={{ padding: 20, backgroundColor: "#e5e7eb", minHeight: "100vh" }}>
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 16,
          padding: "10px 14px",
          borderRadius: 10,
          backgroundColor: "#ffffff",
          border: "1px solid #d4d4d8",
          maxWidth: 1032,
        }}
      >
        <div>
          <strong style={{ fontSize: 14 }}>QueryCast Chart Gallery</strong>
          <span
            data-last-contextmenu={lastContextMenu ? JSON.stringify(lastContextMenu) : ""}
            style={{ marginLeft: 10, fontSize: 12, color: "#71717a" }}
          >
            {lastContextMenu
              ? `Context menu: ${lastContextMenu.source} = ${String(lastContextMenu.value)} @ (${Math.round(lastContextMenu.clientX)}, ${Math.round(lastContextMenu.clientY)})`
              : "5 renderers · 5 themes · 10k-row virtualised table"}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            data-toggle-contextmenu
            onClick={() => {
              setEnableContextMenu((v) => !v);
              setLastContextMenu(null);
            }}
            style={{
              padding: "5px 10px",
              borderRadius: 6,
              border: `1px solid ${enableContextMenu ? "#16a34a" : "#d4d4d8"}`,
              backgroundColor: enableContextMenu ? "#f0fdf4" : "#ffffff",
              color: enableContextMenu ? "#15803d" : "#52525b",
              fontSize: 12,
              fontWeight: 500,
            }}
          >
            Ctx: {enableContextMenu ? "ON" : "OFF"}
          </button>
          {themes.map((t) => {
            const active = !showAll && t.id === activeThemeId;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setShowAll(false);
                  setActiveThemeId(t.id);
                }}
                style={{
                  padding: "5px 10px",
                  borderRadius: 6,
                  border: `1px solid ${active ? "#2563eb" : "#d4d4d8"}`,
                  backgroundColor: active ? "#2563eb" : "#ffffff",
                  color: active ? "#ffffff" : "#18181b",
                  fontSize: 12,
                  fontWeight: 500,
                }}
              >
                {t.name}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setShowAll((v) => !v)}
            style={{
              padding: "5px 10px",
              borderRadius: 6,
              border: `1px solid ${showAll ? "#2563eb" : "#d4d4d8"}`,
              backgroundColor: showAll ? "#2563eb" : "#ffffff",
              color: showAll ? "#ffffff" : "#18181b",
              fontSize: 12,
              fontWeight: 500,
            }}
          >
            All 5
          </button>
        </div>
      </header>

      <div style={{ display: "flex", flexDirection: "column", gap: 24, maxWidth: 1032 }}>
        {showAll ? (
          themes.map((t) => (
            <ThemeShowcase
              key={t.id}
              theme={t}
              tableResult={tableResult}
              initialSelected={selectDemo || t.id === "midnight" ? ["Western Europe"] : []}
              enableContextMenu={enableContextMenu}
              onContextMenuRecord={setLastContextMenu}
            />
          ))
        ) : (
          <ThemeShowcase
            key={`${activeTheme.id}-${selectDemo ? "sel" : "unsel"}`}
            theme={activeTheme}
            tableResult={tableResult}
            initialSelected={selectDemo || activeTheme.id === "midnight" ? ["Western Europe"] : []}
            enableContextMenu={enableContextMenu}
            onContextMenuRecord={setLastContextMenu}
          />
        )}
      </div>
    </div>
  );
}

export default GalleryRoot;
