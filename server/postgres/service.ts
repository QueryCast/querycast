/** PostgreSQL as a live source. The shared query path is `server/live/service.ts`. */
import type { PostgresConnectionInput } from "../../src/data/postgres";
import type { PostgresTableRef } from "../../src/document/types";
import { postgresDialect, postgresTablePath } from "../../src/query/dialect";
import type { Db } from "../db/schema";
import { getBindingOf, storedBindings } from "../live/bindings";
import { connectionErrors } from "../live/connectionError";
import type { SavedConnections } from "../live/savedConnections";
import type { LiveBackend } from "../live/service";
import { startWithin } from "../live/start";
import type { PostgresPools } from "./client";

export function postgresBackend(deps: { db: Db; connections: Pick<SavedConnections<PostgresConnectionInput>, "bound">; pools: PostgresPools }): LiveBackend {
  const { db, connections, pools } = deps;
  return {
    dialect: postgresDialect,
    coalesce: { backslashEscapes: false },
    ...storedBindings(db),
    ...connectionErrors("PostgreSQL"),
    ownerCannotEditMessage:
      "The person who connected this PostgreSQL table can't edit this report any more. Reconnect the table with your own connection.",
    serves: (source) => source.kind === "postgres",

    async find(reportId, dataSourceId) {
      const binding = await getBindingOf<PostgresTableRef>(db, "postgres", reportId, dataSourceId);
      if (!binding) return null;
      return {
        binding,
        table: postgresTablePath(binding.target.schema, binding.target.table),
        runKey: binding.connectionId ?? "",
        async run(sql, signal) {
          const { poolKey, details } = await connections.bound(binding);
          return startWithin(pools.run(poolKey, details, sql), signal);
        },
      };
    },
  };
}
