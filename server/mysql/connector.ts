/** MySQL's setup: what a connection holds, and reading a table with it. */
import type { DatabaseLogin } from "../../src/data/databaseLogin";
import { isMysqlIdentifier, mysqlConnectionLabel, validateMysqlLogin } from "../../src/data/mysql";
import type { LiveTableRef } from "../../src/document/types";
import { booleanColumns, readBooleans } from "../../src/query/booleans";
import { mysqlDialect, mysqlTablePath } from "../../src/query/mysqlDialect";
import type { AppDeps } from "../app";
import type { Cipher } from "../google/credentials";
import type { BoundTo, LiveConnector } from "../live/connector";
import { NO_CONNECTION, savedConnections } from "../live/savedConnections";
import type { Session } from "../live/sessionPools";
import { describeRelation, listRelations, PREVIEW_ROWS, type MysqlPools } from "./client";
import { mysqlBackend } from "./service";

export type MysqlDeps = { cipher: Cipher; pools: MysqlPools };
/** A MySQL "schema" is a database: one connection reads any of them its user may. */
export type MysqlTableRef = Pick<LiveTableRef, "schema" | "table">;

/** Null without a credentials key, which seals the connections. */
export function mysqlConnector(deps: AppDeps): LiveConnector<MysqlTableRef> | null {
  if (!deps.mysql) return null;
  const { cipher, pools } = deps.mysql;
  const connections = savedConnections<DatabaseLogin>(deps, cipher, {
    connector: "mysql",
    name: "MySQL",
    parse(raw) {
      const parsed = validateMysqlLogin(raw as Record<string, unknown>);
      return parsed.ok ? parsed.connection : null;
    },
    /** A blank password or a missing SSL mode keeps the stored one. */
    read(body, stored) {
      const password = typeof body.password === "string" && body.password !== "" ? body.password : (stored?.password ?? "");
      return validateMysqlLogin({ ...(stored && { sslmode: stored.sslmode }), ...body, password });
    },
    view: (details) => {
      const { host, port, database, user, sslmode } = details;
      return { label: mysqlConnectionLabel(details), host, port, database, user, sslmode };
    },
    listTables: ({ poolKey, details }) => pools.withSession(poolKey, details, listRelations),
    discard: pools.discard,
    privateNetworks: pools.privateNetworks,
  });
  const onBound = async <T>(bound: BoundTo<MysqlTableRef>, use: (session: Pick<Session, "query">) => Promise<T>) =>
    connections.setup(await connections.bound(bound), ({ poolKey, details }) => pools.withSession(poolKey, details, use));

  return {
    id: "mysql",
    backend: mysqlBackend({ db: deps.db, connections, pools }),
    rebindForbiddenMessage: "Only the person whose connection this MySQL source uses can change its table or switch it to Live.",

    async readTarget(body, owner) {
      const { schema, table, connectionId } = body;
      if (!isMysqlIdentifier(schema) || !isMysqlIdentifier(table)) return { refusal: { status: 400, error: "Pick a table or view." } };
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
          const column = mysqlDialect.quoteIdent(f.sourceName);
          return `${f.type === "boolean" ? mysqlDialect.booleanColumn!(column) : column} AS d${i}`;
        });
        const result = await session.query(`SELECT ${columns.join(", ")} FROM ${mysqlTablePath(schema, table)} LIMIT ${PREVIEW_ROWS}`);
        const read = readBooleans(result, booleanColumns(fields.map((f) => ({ fieldId: f.id })), { dialect: mysqlDialect, fields }));
        return { ...read, columns: fields.map((f) => f.sourceName) };
      }),

    /** The connection's label names its host, so only its owner sees it. */
    async details({ connectionId, credentialOwner }, isOwner) {
      const stored = isOwner ? await connections.owned(connectionId, credentialOwner) : null;
      return stored ? { connection: mysqlConnectionLabel(stored.details) } : {};
    },

    failure: connections.failure,
    routes: connections.routes,
  };
}
