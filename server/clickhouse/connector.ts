/** ClickHouse's setup: what a connection holds, and reading a table with it. */
import { clickHouseConnectionLabel, validateClickHouseConnection, type ClickHouseConnectionInput } from "../../src/data/clickhouse";
import { isLiveTableName, type LiveTableRef } from "../../src/document/types";
import { clickhouseDialect, clickhouseTablePath } from "../../src/query/clickhouseDialect";
import type { AppDeps } from "../app";
import type { Cipher } from "../google/credentials";
import type { BoundTo, LiveConnector } from "../live/connector";
import { NO_CONNECTION, savedConnections } from "../live/savedConnections";
import { describeRelation, listRelations, type ClickHouseServers } from "./client";
import { clickhouseBackend } from "./service";

export type ClickHouseDeps = { cipher: Cipher; servers: ClickHouseServers };

const PREVIEW_ROWS = 20;

/** Null without a credentials key, which seals the connections. */
export function clickhouseConnector(deps: AppDeps): LiveConnector<LiveTableRef> | null {
  if (!deps.clickhouse) return null;
  const { cipher, servers } = deps.clickhouse;
  const connections = savedConnections<ClickHouseConnectionInput>(deps, cipher, {
    connector: "clickhouse",
    name: "ClickHouse",
    parse(raw) {
      const parsed = validateClickHouseConnection(raw as Record<string, unknown>);
      return parsed.ok ? parsed.connection : null;
    },
    // A blank password on an edit keeps the stored one.
    read: (body, stored) => validateClickHouseConnection({ ...body, password: body.password || stored?.password }),
    view: (details) => {
      const { url, database, user } = details;
      return { label: clickHouseConnectionLabel(details), url, database, user };
    },
    listTables: ({ poolKey, details }) => listRelations((sql) => servers.run(poolKey, details, sql).result, details.database),
    discard: servers.discard,
    privateNetworks: servers.privateNetworks,
  });
  const onBound = async <T>(bound: BoundTo<LiveTableRef>, use: (query: (sql: string) => ReturnType<typeof servers.run>["result"]) => Promise<T>) =>
    connections.setup(await connections.bound(bound), ({ poolKey, details }) => use((sql) => servers.run(poolKey, details, sql).result));

  return {
    id: "clickhouse",
    backend: clickhouseBackend({ db: deps.db, connections, servers }),
    rebindForbiddenMessage: "Only the person whose connection this ClickHouse source uses can change its table or switch it to Live.",

    async readTarget(body, owner) {
      const { schema, table, connectionId } = body;
      if (!isLiveTableName(schema) || !isLiveTableName(table)) return { refusal: { status: 400, error: "Pick a database and a table or view." } };
      const stored = await connections.owned(connectionId, owner);
      return stored ? { connectionId: stored.id, target: { schema, table } } : { refusal: NO_CONNECTION };
    },

    async describe(bound) {
      const { schema, table } = bound.target;
      const { fields, rowEstimate, skipped } = await onBound(bound, (query) => describeRelation(query, schema, table));
      return { fields, rowCount: rowEstimate, skipped };
    },

    preview: (bound) =>
      onBound(bound, async (query) => {
        const { schema, table } = bound.target;
        const { fields } = await describeRelation(query, schema, table);
        if (fields.length === 0) return { columns: [], rows: [] };
        const columns = fields.map((f) => clickhouseDialect.quoteIdent(f.sourceName)).join(", ");
        return query(`SELECT ${columns} FROM ${clickhouseTablePath(schema, table)} LIMIT ${PREVIEW_ROWS}`);
      }),

    /** The connection's label names its host, so only its owner sees it. */
    async details({ connectionId, credentialOwner }, isOwner) {
      const stored = isOwner ? await connections.owned(connectionId, credentialOwner) : null;
      return stored ? { connection: clickHouseConnectionLabel(stored.details) } : {};
    },

    failure: connections.failure,
    routes: connections.routes,
  };
}
