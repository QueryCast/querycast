/** Snowflake as a live source. The shared query path is `server/live/service.ts`. */
import type { SnowflakeConnectionInput } from "../../src/data/snowflake";
import type { LiveTableRef } from "../../src/document/types";
import { snowflakeDialect, snowflakeTablePath } from "../../src/query/snowflakeDialect";
import type { Db } from "../db/schema";
import { getBindingOf, storedBindings } from "../live/bindings";
import { connectionErrors } from "../live/connectionError";
import type { SavedConnections } from "../live/savedConnections";
import type { LiveBackend } from "../live/service";
import { startWithin } from "../live/start";
import type { SnowflakeClient } from "./client";

export function snowflakeBackend(deps: { db: Db; connections: Pick<SavedConnections<SnowflakeConnectionInput>, "bound">; client: SnowflakeClient }): LiveBackend {
  const { db, connections, client } = deps;
  return {
    dialect: snowflakeDialect,
    coalesce: { backslashEscapes: true },
    ...storedBindings(db),
    ...connectionErrors("Snowflake"),
    ownerCannotEditMessage:
      "The person who connected this Snowflake table can't edit this report any more. Reconnect the table with your own connection.",
    serves: (source) => source.kind === "snowflake",

    async find(reportId, dataSourceId) {
      const binding = await getBindingOf<LiveTableRef>(db, "snowflake", reportId, dataSourceId);
      if (!binding) return null;
      return {
        binding,
        table: snowflakeTablePath(binding.target),
        runKey: binding.connectionId ?? "",
        async run(sql, signal) {
          const { details } = await connections.bound(binding);
          return startWithin(client.run(details, sql), signal);
        },
      };
    },
  };
}
