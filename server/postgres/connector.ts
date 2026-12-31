/** PostgreSQL's setup: what a connection holds, and reading a table with it. */
import { isPostgresIdentifier, parsePostgresUrl, postgresConnectionLabel, validatePostgresConnection, type PostgresConnectionInput, type PostgresConnectionValidation } from "../../src/data/postgres";
import type { PostgresTableRef } from "../../src/document/types";
import { postgresDialect, postgresTablePath } from "../../src/query/dialect";
import type { AppDeps } from "../app";
import type { Cipher } from "../google/credentials";
import type { BoundTo, LiveConnector } from "../live/connector";
import { NO_CONNECTION, savedConnections } from "../live/savedConnections";
import { describeRelation, listRelations, PREVIEW_ROWS, type PostgresPools, type PostgresSession } from "./client";
import { postgresBackend } from "./service";

export type PostgresDeps = { cipher: Cipher; pools: PostgresPools };

/** `stored`: a blank password or a missing SSL mode keeps the stored one. */
function readConnection(body: Record<string, unknown>, stored?: PostgresConnectionInput): PostgresConnectionValidation {
  if (typeof body.url === "string" && body.url.trim()) return parsePostgresUrl(body.url, stored?.sslmode);
  const password = typeof body.password === "string" && body.password !== "" ? body.password : (stored?.password ?? "");
  return validatePostgresConnection({ ...(stored && { sslmode: stored.sslmode }), ...body, password });
}

/** Null without a credentials key, which seals the connections. */
export function postgresConnector(deps: AppDeps): LiveConnector<PostgresTableRef> | null {
  if (!deps.postgres) return null;
  const { cipher, pools } = deps.postgres;
  const connections = savedConnections<PostgresConnectionInput>(deps, cipher, {
    connector: "postgres",
    name: "PostgreSQL",
    parse(raw) {
      const parsed = validatePostgresConnection(raw as Record<string, unknown>);
      return parsed.ok ? parsed.connection : null;
    },
    read: readConnection,
    view: (details) => {
      const { host, port, database, user, sslmode } = details;
      return { label: postgresConnectionLabel(details), host, port, database, user, sslmode };
    },
    listTables: ({ poolKey, details }) => pools.withSession(poolKey, details, listRelations),
    discard: pools.discard,
    privateNetworks: pools.privateNetworks,
  });
  const onBound = async <T>(bound: BoundTo<PostgresTableRef>, use: (session: PostgresSession) => Promise<T>) =>
    connections.setup(await connections.bound(bound), ({ poolKey, details }) => pools.withSession(poolKey, details, use));

  return {
    id: "postgres",
    backend: postgresBackend({ db: deps.db, connections, pools }),
    rebindForbiddenMessage: "Only the person whose connection this PostgreSQL source uses can change its table or switch it to Live.",

    async readTarget(body, owner) {
      const { schema, table, connectionId } = body;
      if (!isPostgresIdentifier(schema) || !isPostgresIdentifier(table)) return { refusal: { status: 400, error: "Pick a schema and a table or view." } };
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
        const columns = fields.map((f) => postgresDialect.quoteIdent(f.sourceName)).join(", ");
        return session.query(`SELECT ${columns} FROM ${postgresTablePath(schema, table)} LIMIT ${PREVIEW_ROWS}`);
      }),

    /** The connection's label names its host, so only its owner sees it. */
    async details({ connectionId, credentialOwner }, isOwner) {
      const stored = isOwner ? await connections.owned(connectionId, credentialOwner) : null;
      return stored ? { connection: postgresConnectionLabel(stored.details) } : {};
    },

    failure: connections.failure,
    routes: connections.routes,
  };
}
