/** SQL Server as a live source. The shared query path is `server/live/service.ts`. */
import type { DatabaseLogin } from "../../src/data/databaseLogin";
import { sqlserverDialect, sqlserverTablePath } from "../../src/query/sqlserverDialect";
import type { Db } from "../db/schema";
import { getBindingOf, storedBindings } from "../live/bindings";
import { connectionErrors } from "../live/connectionError";
import type { SavedConnections } from "../live/savedConnections";
import type { LiveBackend } from "../live/service";
import { startWithin } from "../live/start";
import type { SqlserverPools } from "./client";
import type { SqlserverTableRef } from "./connector";

export function sqlserverBackend(deps: { db: Db; connections: Pick<SavedConnections<DatabaseLogin>, "bound">; pools: SqlserverPools }): LiveBackend {
  const { db, connections, pools } = deps;
  return {
    dialect: sqlserverDialect,
    coalesce: { backslashEscapes: false, bracketIdentifiers: true },
    ...storedBindings(db),
    ...connectionErrors("SQL Server"),
    ownerCannotEditMessage:
      "The person who connected this SQL Server table can't edit this report any more. Reconnect the table with your own connection.",
    serves: (source) => source.kind === "sqlserver",

    async find(reportId, dataSourceId) {
      const binding = await getBindingOf<SqlserverTableRef>(db, "sqlserver", reportId, dataSourceId);
      if (!binding) return null;
      return {
        binding,
        table: sqlserverTablePath(binding.target.schema, binding.target.table),
        runKey: binding.connectionId ?? "",
        async run(sql, signal) {
          const { poolKey, details } = await connections.bound(binding);
          return startWithin(pools.run(poolKey, details, sql), signal);
        },
      };
    },
  };
}
