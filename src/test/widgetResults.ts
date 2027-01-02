import { typedTableSql } from "../data/cast";
import { quoteIdent, quoteLiteral, rawTableFor, tableFor } from "../data/tables";
import { isDataWidget } from "../document/selectors";
import type { Report, ParameterState, ScalarValue } from "../document/types";
import { booleanColumns, readBooleans } from "../query/booleans";
import type { ComparisonStatus } from "../query/comparisonSpec";
import { resolveCalendar } from "../query/calendar";
import { filtersFromDefaults } from "../query/interaction";
import { parameterBindings } from "../query/parameters";
import { appliedFilters, savedFilterPredicates } from "../query/savedFilters";
import { planWidget, type WidgetQueryInteraction } from "../query/widgetData";
import { openCatalog } from "./duckdbNode";
import type { QueryResult } from "../query/result";
import type { SqlSource } from "../query/sql";
import { runChartQueryBundle, type SparklineMeta, type WidgetQueryResults } from "../query/widgetQueryBundle";

type InlineRow = Readonly<Record<string, ScalarValue>>;
type WidgetQuery = {
  report: Report;
  widgetId: string;
  interaction: WidgetQueryInteraction & {
    today?: string;
    opened?: boolean;
    parameters?: ParameterState;
  };
  /** Plans the CSV download instead of what the widget draws. */
  download?: boolean;
  rows: readonly InlineRow[];
};

export type WidgetQuerySession = {
  run(input: Omit<WidgetQuery, "rows">): Promise<WidgetQueryResults & { comparisonStatus?: ComparisonStatus; sparklineMeta?: SparklineMeta }>;
  dispose(): Promise<void>;
};

export async function createWidgetQuerySession(ds: Report["dataSources"][number], rows: readonly InlineRow[]): Promise<WidgetQuerySession> {
  const source = { table: tableFor(ds.id), fields: ds.fields };
  const catalog = await openCatalog();
  try {
    const columns = [...new Set(ds.fields.filter((field) => field.formula === undefined).map((field) => field.sourceName))];
    if (columns.length === 0) columns.push("_empty");
    const raw = quoteIdent(rawTableFor(ds.id));
    await catalog.exec(`CREATE TABLE ${raw} (${columns.map((col) => `${quoteIdent(col)} VARCHAR`).join(", ")})`);
    if (rows.length > 0) {
      const tuples = rows.map((row) => {
        const values = columns.map((col) => {
          const value = Object.hasOwn(row, col) ? row[col] : undefined;
          return value == null ? "NULL" : quoteLiteral(String(value));
        });
        return `(${values.join(", ")})`;
      });
      await catalog.exec(`INSERT INTO ${raw} VALUES ${tuples.join(", ")}`);
    }

    await catalog.exec(typedTableSql(ds));
  } catch (error) {
    await catalog.close();
    throw error;
  }

  return {
    run: (input) => runPlannedWidget(input, ds, source, catalog.query),
    dispose: catalog.close,
  };
}

/** Plans a widget as the app does and runs its queries through `query`, so a live source's engine can stand in for DuckDB. */
export async function runPlannedWidget(
  { report, widgetId, interaction, download }: Omit<WidgetQuery, "rows">,
  ds: Report["dataSources"][number],
  source: SqlSource,
  query: (sql: string) => Promise<QueryResult>,
) {
  const page = report.pages.find((p) => p.widgets.some((w) => w.id === widgetId));
  const widget = page?.widgets.find((w) => w.id === widgetId);
  if (widget && !isDataWidget(widget)) throw new Error(`Widget ${widgetId} is a decoration and has no data`);
  if (!widget || !page) throw new Error(`Unknown widget: ${widgetId}`);
  if (widget.dataSourceId !== ds.id) throw new Error(`Widget ${widgetId} targets ${widget.dataSourceId}, not ${ds.id}`);
  const opened = interaction.opened ? { ...interaction, filters: { ...filtersFromDefaults(report, interaction.today), ...interaction.filters } } : interaction;
  const savedFilters = savedFilterPredicates(appliedFilters(report, page.id, widget));
  const reportDs = report.dataSources.find((d) => d.id === ds.id) ?? ds;
  const bindings = parameterBindings(reportDs, interaction.parameters);
  const runSource = bindings.length > 0 ? { ...source, fields: reportDs.fields, parameters: bindings } : { ...source, fields: reportDs.fields };
  const plan = planWidget({ widget, source: runSource, calendar: resolveCalendar(report), interaction: opened, today: opened.today, savedFilters, namedPeriods: report.namedPeriods, download });
  const resolved = plan.kind === "anchor" ? plan.resolve((await query(plan.anchorQuery)).rows[0]) : plan;
  if (resolved.kind === "error") throw new Error(resolved.message);
  if (resolved.kind === "none") throw new Error(`Widget ${widgetId} has no queryable fields`);
  if (resolved.kind === "options") return { options: readBooleans(await query(resolved.sql), booleanColumns(widget.query.dimensions, runSource)) };
  const booleans = booleanColumns(resolved.spec.dimensions, runSource);
  return {
    ...(await runChartQueryBundle(resolved.queries, async (sql) => readBooleans(await query(sql), booleans))),
    comparisonStatus: resolved.comparisonStatus,
    ...(resolved.sparklineMeta && { sparklineMeta: resolved.sparklineMeta }),
  };
}

export async function runWidgetQuery({ report, widgetId, interaction, download, rows }: WidgetQuery): Promise<
  WidgetQueryResults & { comparisonStatus?: ComparisonStatus; sparklineMeta?: SparklineMeta }
> {
  const widget = report.pages.flatMap((page) => page.widgets).find((widget) => widget.id === widgetId);
  if (widget && !isDataWidget(widget)) throw new Error(`Widget ${widgetId} is a decoration and has no data`);
  if (!widget) throw new Error(`Unknown widget: ${widgetId}`);
  const ds = report.dataSources.find((source) => source.id === widget.dataSourceId);
  if (!ds) throw new Error(`Widget ${widgetId} has no data source`);

  const session = await createWidgetQuerySession(ds, rows);
  try {
    return await session.run({ report, widgetId, interaction, download });
  } finally {
    await session.dispose();
  }
}
