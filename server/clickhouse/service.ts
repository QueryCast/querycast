/** ClickHouse as a live source. The shared query path is `server/live/service.ts`. */
import type { ClickHouseConnectionInput } from "../../src/data/clickhouse";
import type { LiveTableRef } from "../../src/document/types";
import { clickhouseDialect, clickhouseTablePath } from "../../src/query/clickhouseDialect";
import type { Db } from "../db/schema";
import { getBindingOf, storedBindings } from "../live/bindings";
import { connectionErrors } from "../live/connectionError";
import type { SavedConnections } from "../live/savedConnections";
import type { LiveBackend } from "../live/service";
import { startWithin } from "../live/start";
import type { ClickHouseServers } from "./client";

export function clickhouseBackend(deps: { db: Db; connections: Pick<SavedConnections<ClickHouseConnectionInput>, "bound">; servers: ClickHouseServers }): LiveBackend {
  const { db, connections, servers } = deps;
  return {
    dialect: clickhouseDialect,
    coalesce: { backslashEscapes: true },
    ...storedBindings(db),
    ...connectionErrors("ClickHouse"),
    ownerCannotEditMessage:
      "The person who connected this ClickHouse table can't edit this report any more. Reconnect the table with your own connection.",
    serves: (source) => source.kind === "clickhouse",

    async find(reportId, dataSourceId) {
      const binding = await getBindingOf<LiveTableRef>(db, "clickhouse", reportId, dataSourceId);
      if (!binding) return null;
      return {
        binding,
        table: clickhouseTablePath(binding.target.schema, binding.target.table),
        runKey: binding.connectionId ?? "",
        async run(sql, signal) {
          const { poolKey, details } = await connections.bound(binding);
          return startWithin(servers.run(poolKey, details, sql), signal);
        },
      };
    },
  };
}
