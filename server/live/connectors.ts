/** Every live connector. A new one is a line here, and its entry in `src/components/connectors/live.tsx`. */
import type { AppDeps } from "../app";
import { bigqueryConnector } from "../bigquery/connector";
import { clickhouseConnector } from "../clickhouse/connector";
import { mysqlConnector } from "../mysql/connector";
import { motherduckConnector } from "../motherduck/connector";
import { postgresConnector } from "../postgres/connector";
import type { LiveConnector } from "./connector";

/** Those this server is set up for. */
export function liveConnectors(deps: AppDeps): LiveConnector[] {
  return [bigqueryConnector(deps), postgresConnector(deps), clickhouseConnector(deps), mysqlConnector(deps), motherduckConnector(deps)].filter((connector) => connector !== null);
}
