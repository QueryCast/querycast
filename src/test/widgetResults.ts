import { createRequire } from "node:module";
import * as duckdb from "@duckdb/duckdb-wasm/blocking";
import { rebuildTypedTable } from "../data/csv";
import { arrowToPlain } from "../data/duckdb";
import { quoteIdent, quoteLiteral, rawTableFor, tableFor } from "../data/tables";
import { isDataWidget } from "../document/selectors";
import type { Report, ParameterState, ScalarValue } from "../document/types";
import type { ComparisonStatus } from "../query/comparisonSpec";
import { resolveCalendar } from "../query/calendar";
import { filtersFromDefaults } from "../query/interaction";
import { parameterBindings } from "../query/parameters";
import { appliedFilters, savedFilterPredicates } from "../query/savedFilters";
import { planWidget, type WidgetQueryInteraction } from "../query/widgetData";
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
  rows: readonly InlineRow[];
};

const require = createRequire(import.meta.url);
const bundle = {
  mvp: {
    mainModule: require.resolve("@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm"),
    mainWorker: require.resolve("@duckdb/duckdb-wasm/dist/duckdb-node-mvp.worker.cjs"),
  },
};

// Instantiating DuckDB-WASM is the slow part (seconds under load), so it happens once per test file.
// Each call attaches its own empty in-memory catalog and detaches it afterwards, so calls stay isolated.
let instance: Promise<duckdb.DuckDBBindings> | null = null;
let catalogSeq = 0;
function duckDb(): Promise<duckdb.DuckDBBindings> {
  instance ??= (async () => {
    const db = await duckdb.createDuckDB(bundle, new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
    await db.instantiate();
    db.open({ query: { castBigIntToDouble: true, castDecimalToDouble: true } });
    return db;
  })();
  return instance;
}

export type WidgetQuerySession = {
  run(input: Omit<WidgetQuery, "rows">): Promise<WidgetQueryResults & { comparisonStatus?: ComparisonStatus; sparklineMeta?: SparklineMeta }>;
  dispose(): void;
};

export async function createWidgetQuerySession(ds: Report["dataSources"][number], rows: readonly InlineRow[]): Promise<WidgetQuerySession> {
  const source = { table: tableFor(ds.id), fields: ds.fields };
  const db = await duckDb();
  const connection = db.connect();
  const catalog = `fixture_${++catalogSeq}`;
  connection.query(`ATTACH ':memory:' AS ${catalog}`);
  connection.query(`USE ${catalog}`);
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    connection.query("USE memory");
    connection.query(`DETACH ${catalog}`);
    connection.close();
  };
  try {
    const columns = [...new Set(ds.fields.filter((field) => field.formula === undefined).map((field) => field.sourceName))];
    if (columns.length === 0) columns.push("_empty");
    const raw = quoteIdent(rawTableFor(ds.id));
    connection.query(`CREATE TABLE ${raw} (${columns.map((col) => `${quoteIdent(col)} VARCHAR`).join(", ")})`);
    if (rows.length > 0) {
      const tuples = rows.map((row) => {
        const values = columns.map((col) => {
          const value = Object.hasOwn(row, col) ? row[col] : undefined;
          return value == null ? "NULL" : quoteLiteral(String(value));
        });
        return `(${values.join(", ")})`;
      });
      connection.query(`INSERT INTO ${raw} VALUES ${tuples.join(", ")}`);
    }

    await rebuildTypedTable(ds, {
      query: async (sql) => arrowToPlain(connection.query(sql)),
      exec: async (sql) => {
        connection.query(sql);
      },
    });
  } catch (error) {
    dispose();
    throw error;
  }

  const query = (sql: string) => arrowToPlain(connection.query(sql));
  return {
    async run({ report, widgetId, interaction }) {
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
      const plan = planWidget({ widget, source: runSource, calendar: resolveCalendar(report), interaction: opened, today: opened.today, savedFilters, namedPeriods: report.namedPeriods });
      const resolved = plan.kind === "anchor" ? plan.resolve(query(plan.anchorQuery).rows[0]) : plan;
      if (resolved.kind === "error") throw new Error(resolved.message);
      if (resolved.kind === "none") throw new Error(`Widget ${widgetId} has no queryable fields`);
      if (resolved.kind === "options") return { options: query(resolved.sql) };
      return {
        ...(await runChartQueryBundle(resolved.queries, async (sql) => query(sql))),
        comparisonStatus: resolved.comparisonStatus,
        ...(resolved.sparklineMeta && { sparklineMeta: resolved.sparklineMeta }),
      };
    },
    dispose,
  };
}

export async function runWidgetQuery({ report, widgetId, interaction, rows }: WidgetQuery): Promise<
  WidgetQueryResults & { comparisonStatus?: ComparisonStatus; sparklineMeta?: SparklineMeta }
> {
  const widget = report.pages.flatMap((page) => page.widgets).find((widget) => widget.id === widgetId);
  if (widget && !isDataWidget(widget)) throw new Error(`Widget ${widgetId} is a decoration and has no data`);
  if (!widget) throw new Error(`Unknown widget: ${widgetId}`);
  const ds = report.dataSources.find((source) => source.id === widget.dataSourceId);
  if (!ds) throw new Error(`Widget ${widgetId} has no data source`);

  const session = await createWidgetQuerySession(ds, rows);
  try {
    return await session.run({ report, widgetId, interaction });
  } finally {
    session.dispose();
  }
}
