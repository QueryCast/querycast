/** SQL Server's setup: what a connection holds, and reading a table with it. */
import type { DatabaseLogin } from "../../src/data/databaseLogin";
import { isSqlserverIdentifier, sqlserverConnectionLabel, validateSqlserverLogin } from "../../src/data/sqlserver";
import type { LiveTableRef } from "../../src/document/types";
import { booleanColumns, readBooleans } from "../../src/query/booleans";
import { sqlserverDialect, sqlserverTablePath } from "../../src/query/sqlserverDialect";
import type { AppDeps } from "../app";
import type { Cipher } from "../google/credentials";
import type { BoundTo, LiveConnector } from "../live/connector";
import { NO_CONNECTION, savedConnections } from "../live/savedConnections";
import type { Session } from "../live/sessionPools";
import { describeRelation, listRelations, PREVIEW_ROWS, type SqlserverPools } from "./client";
import { sqlserverBackend } from "./service";

export type SqlserverDeps = { cipher: Cipher; pools: SqlserverPools };
export type SqlserverTableRef = Pick<LiveTableRef, "schema" | "table">;

/** Null without a credentials key, which seals the connections. */
export function sqlserverConnector(deps: AppDeps): LiveConnector<SqlserverTableRef> | null {
  if (!deps.sqlserver) return null;
  const { cipher, pools } = deps.sqlserver;
  const connections = savedConnections<DatabaseLogin>(deps, cipher, {
    connector: "sqlserver",
    name: "SQL Server",
    parse(raw) {
      const parsed = validateSqlserverLogin(raw as Record<string, unknown>);
      return parsed.ok ? parsed.connection : null;
    },
    /** A blank password or a missing SSL mode keeps the stored one. */
    read(body, stored) {
      const password = typeof body.password === "string" && body.password !== "" ? body.password : (stored?.password ?? "");
      return validateSqlserverLogin({ ...(stored && { sslmode: stored.sslmode }), ...body, password });
    },
    view: (details) => {
      const { host, port, database, user, sslmode } = details;
      return { label: sqlserverConnectionLabel(details), host, port, database, user, sslmode };
    },
    listTables: ({ poolKey, details }) => pools.withSession(poolKey, details, listRelations),
    discard: pools.discard,
    privateNetworks: pools.privateNetworks,
  });
  const onBound = async <T>(bound: BoundTo<SqlserverTableRef>, use: (session: Pick<Session, "query">) => Promise<T>) =>
    connections.setup(await connections.bound(bound), ({ poolKey, details }) => pools.withSession(poolKey, details, use));

  return {
    id: "sqlserver",
    backend: sqlserverBackend({ db: deps.db, connections, pools }),
    rebindForbiddenMessage: "Only the person whose connection this SQL Server source uses can change its table or switch it to Live.",

    async readTarget(body, owner) {
      const { schema, table, connectionId } = body;
      if (!isSqlserverIdentifier(schema) || !isSqlserverIdentifier(table)) return { refusal: { status: 400, error: "Pick a table or view." } };
      const stored = await connections.owned(connectionId, owner);
      return stored ? { connectionId: stored.id, target: { schema, table } } : { refusal: NO_CONNECTION };
    },

    async describe(bound) {
      const { schema, table } = bound.target;
      const { fields, rowEstimate, skipped } = await onBound(bound, (session) => describeRelation(session, schema, table));
      return { fields, rowCount: rowEstimate, skipped };
    },

    preview: (bound) =>
      onBound(bound, async (session) => {
        const { schema, table } = bound.target;
        const { fields } = await describeRelation(session, schema, table);
        if (fields.length === 0) return { columns: [], rows: [] };
        const columns = fields.map((f, i) => {
          const column = sqlserverDialect.quoteIdent(f.sourceName);
          return `${f.type === "boolean" ? sqlserverDialect.booleanColumn!(column) : column} AS d${i}`;
        });
        const result = await session.query(`SELECT TOP ${PREVIEW_ROWS} ${columns.join(", ")} FROM ${sqlserverTablePath(schema, table)}`);
        const read = readBooleans(result, booleanColumns(fields.map((f) => ({ fieldId: f.id })), { dialect: sqlserverDialect, fields }));
        return { ...read, columns: fields.map((f) => f.sourceName) };
      }),

    /** The connection's label names its host, so only its owner sees it. */
    async details({ connectionId, credentialOwner }, isOwner) {
      const stored = isOwner ? await connections.owned(connectionId, credentialOwner) : null;
      return stored ? { connection: sqlserverConnectionLabel(stored.details) } : {};
    },

    failure: connections.failure,
    routes: connections.routes,
  };
}
