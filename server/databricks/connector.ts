/** Databricks's setup: what a connection holds, and reading a table with it. */
import { databricksConnectionLabel, validateDatabricksConnection, type DatabricksConnectionInput } from "../../src/data/databricks";
import type { LiveTableRef } from "../../src/document/types";
import { databricksDialect, databricksTablePath, isDatabricksIdentifier } from "../../src/query/databricksDialect";
import type { AppDeps } from "../app";
import type { Cipher } from "../google/credentials";
import type { BoundTo, LiveConnector } from "../live/connector";
import { NO_CONNECTION, savedConnections } from "../live/savedConnections";
import type { LiveConnection } from "../live/connections";
import { PREVIEW_ROWS, type DatabricksClient } from "./client";
import { databricksBackend } from "./service";

export type DatabricksDeps = { cipher: Cipher; client: DatabricksClient };

/** Null without a credentials key, which seals the connections. */
export function databricksConnector(deps: AppDeps): LiveConnector<LiveTableRef> | null {
  if (!deps.databricks) return null;
  const { cipher, client } = deps.databricks;
  const connections = savedConnections<DatabricksConnectionInput>(deps, cipher, {
    connector: "databricks",
    name: "Databricks",
    parse(raw) {
      const parsed = validateDatabricksConnection(raw as Record<string, unknown>);
      return parsed.ok ? parsed.connection : null;
    },
    read(body, stored) {
      const blank = typeof body.clientSecret !== "string" || body.clientSecret.trim() === "";
      return validateDatabricksConnection({ ...body, ...(blank && { clientSecret: stored?.clientSecret }) });
    },
    view: (details) => {
      const { host, warehouseId, clientId } = details;
      return { label: databricksConnectionLabel(details), host, warehouseId, clientId };
    },
    listTables: ({ poolKey, details }) => client.listTables(poolKey, details),
    discard: client.discard,
    // Only Databricks's own hosts are accepted, so the setting has nothing to refuse here.
    privateNetworks: "allow",
  });
  const onBound = async <T>(bound: BoundTo<LiveTableRef>, use: (connection: LiveConnection<DatabricksConnectionInput>) => Promise<T>) =>
    connections.setup(await connections.bound(bound), use);

  return {
    id: "databricks",
    backend: databricksBackend({ db: deps.db, connections, client }),
    rebindForbiddenMessage: "Only the person whose connection this Databricks source uses can change its table or switch it to Live.",

    async readTarget(body, owner) {
      const { catalog, schema, table, connectionId } = body;
      if (!isDatabricksIdentifier(catalog) || !isDatabricksIdentifier(schema) || !isDatabricksIdentifier(table)) {
        return { refusal: { status: 400, error: "Pick a catalog, a schema and a table or view." } };
      }
      const stored = await connections.owned(connectionId, owner);
      return stored ? { connectionId: stored.id, target: { catalog, schema, table } } : { refusal: NO_CONNECTION };
    },

    async describe(bound) {
      const { fields, skipped } = await onBound(bound, ({ poolKey, details }) => client.describeTable(poolKey, details, bound.target));
      return { fields, rowCount: null, skipped };
    },

    preview: (bound) =>
      onBound(bound, async ({ poolKey, details }) => {
        const { fields } = await client.describeTable(poolKey, details, bound.target);
        if (fields.length === 0) return { columns: [], rows: [] };
        const columns = fields.map((f) => databricksDialect.quoteIdent(f.sourceName)).join(", ");
        return client.run(poolKey, details, `SELECT ${columns} FROM ${databricksTablePath(bound.target)} LIMIT ${PREVIEW_ROWS}`).result;
      }),

    /** The connection's label names its workspace, so only its owner sees it. */
    async details({ connectionId, credentialOwner }, isOwner) {
      const stored = isOwner ? await connections.owned(connectionId, credentialOwner) : null;
      return stored ? { connection: databricksConnectionLabel(stored.details) } : {};
    },

    failure: connections.failure,
    routes: connections.routes,
  };
}
