/** MySQL as a live source. The shared query path is `server/live/service.ts`. */
import type { DatabaseLogin } from "../../src/data/databaseLogin";
import { mysqlDialect, mysqlTablePath } from "../../src/query/mysqlDialect";
import type { Db } from "../db/schema";
import { getBindingOf, storedBindings } from "../live/bindings";
import { connectionErrors } from "../live/connectionError";
import type { SavedConnections } from "../live/savedConnections";
import type { LiveBackend } from "../live/service";
import { startWithin } from "../live/start";
import type { MysqlPools } from "./client";
import type { MysqlTableRef } from "./connector";

export function mysqlBackend(deps: { db: Db; connections: Pick<SavedConnections<DatabaseLogin>, "bound">; pools: MysqlPools }): LiveBackend {
  const { db, connections, pools } = deps;
  return {
    dialect: mysqlDialect,
    coalesce: { backslashEscapes: true, plainBackticks: true },
    ...storedBindings(db),
    ...connectionErrors("MySQL"),
    ownerCannotEditMessage:
      "The person who connected this MySQL table can't edit this report any more. Reconnect the table with your own connection.",
    serves: (source) => source.kind === "mysql",

    async find(reportId, dataSourceId) {
      const binding = await getBindingOf<MysqlTableRef>(db, "mysql", reportId, dataSourceId);
      if (!binding) return null;
      return {
        binding,
        table: mysqlTablePath(binding.target.schema, binding.target.table),
        runKey: binding.connectionId ?? "",
        async run(sql, signal) {
          const { poolKey, details } = await connections.bound(binding);
          return startWithin(pools.run(poolKey, details, sql), signal);
        },
      };
    },
  };
}
