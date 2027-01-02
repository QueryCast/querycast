/** Databricks as a live source. The shared query path is `server/live/service.ts`. */
import type { DatabricksConnectionInput } from "../../src/data/databricks";
import type { LiveTableRef } from "../../src/document/types";
import { databricksDialect, databricksTablePath } from "../../src/query/databricksDialect";
import type { Db } from "../db/schema";
import { getBindingOf, storedBindings } from "../live/bindings";
import { connectionErrors } from "../live/connectionError";
import type { SavedConnections } from "../live/savedConnections";
import type { LiveBackend } from "../live/service";
import { startWithin } from "../live/start";
import type { DatabricksClient } from "./client";

export function databricksBackend(deps: { db: Db; connections: Pick<SavedConnections<DatabricksConnectionInput>, "bound">; client: DatabricksClient }): LiveBackend {
  const { db, connections, client } = deps;
  return {
    dialect: databricksDialect,
    coalesce: { backslashEscapes: true },
    ...storedBindings(db),
    ...connectionErrors("Databricks"),
    ownerCannotEditMessage:
      "The person who connected this Databricks table can't edit this report any more. Reconnect the table with your own connection.",
    serves: (source) => source.kind === "databricks",

    async find(reportId, dataSourceId) {
      const binding = await getBindingOf<LiveTableRef>(db, "databricks", reportId, dataSourceId);
      if (!binding) return null;
      return {
        binding,
        table: databricksTablePath(binding.target),
        runKey: binding.connectionId ?? "",
        async run(sql, signal) {
          const { poolKey, details } = await connections.bound(binding);
          return startWithin(client.run(poolKey, details, sql), signal);
        },
      };
    },
  };
}
