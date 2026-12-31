import { tableFor } from "../data/tables";
import { useDocumentStore } from "../document/store";
import { isLiveSource, type DataSource, type ParameterState, type Report } from "../document/types";
import { clickhouseDialect, clickhouseTablePath } from "../query/clickhouseDialect";
import { bigqueryDialect, postgresDialect, postgresTablePath, type SqlDialect } from "../query/dialect";
import { mysqlDialect, mysqlTablePath } from "../query/mysqlDialect";
import { sqlserverDialect, sqlserverTablePath } from "../query/sqlserverDialect";
import { bigQueryTablePath } from "../query/liveProtocol";
import { parameterBindings } from "../query/parameters";
import type { SqlSource } from "../query/sql";
import { useUiStore } from "../ui/store";

const NO_PARAMS: ParameterState = {};

/** Where a live source's statements run, as the server compiles them. */
function liveTarget(ds: DataSource): { table: string; dialect: SqlDialect } | null {
  if (ds.bigquery) return { table: bigQueryTablePath(ds.bigquery), dialect: bigqueryDialect };
  if (ds.postgres) return { table: postgresTablePath(ds.postgres.schema, ds.postgres.table), dialect: postgresDialect };
  if (ds.kind === "clickhouse" && ds.liveTable) return { table: clickhouseTablePath(ds.liveTable.schema, ds.liveTable.table), dialect: clickhouseDialect };
  if (ds.kind === "mysql" && ds.liveTable) return { table: mysqlTablePath(ds.liveTable.schema, ds.liveTable.table), dialect: mysqlDialect };
  if (ds.kind === "sqlserver" && ds.liveTable) return { table: sqlserverTablePath(ds.liveTable.schema, ds.liveTable.table), dialect: sqlserverDialect };
  return null;
}

export function useSqlSource(ds: DataSource | undefined): SqlSource | null {
  const calendar = useDocumentStore((s) => s.report.calendar);
  const hasParameters = Boolean(ds?.parameters?.length);
  const parameterValues = useUiStore((s) => (hasParameters ? s.parameters : NO_PARAMS));
  return sqlSourceFor(ds, calendar, parameterValues);
}

export function sqlSourceFor(
  ds: DataSource | undefined,
  calendar: Report["calendar"],
  parameterValues: ParameterState,
): SqlSource | null {
  const bindings = ds?.parameters?.length ? parameterBindings(ds, parameterValues) : undefined;
  const live = ds && isLiveSource(ds) ? liveTarget(ds) : null;
  return ds
        ? {
            table: live ? live.table : tableFor(ds.id),
            fields: ds.fields,
            ...(live ? { dialect: live.dialect } : {}),
            ...(calendar ? { calendar } : {}),
            ...(bindings && bindings.length > 0 ? { parameters: bindings } : {}),
          }
        : null;
}
