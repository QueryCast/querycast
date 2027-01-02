/** Snowflake's setup: what a connection holds, and reading a table with it. */
import { snowflakeConnectionLabel, validateSnowflakeConnection, type SnowflakeConnectionInput, type SnowflakeConnectionValidation } from "../../src/data/snowflake";
import { isLiveTableName, type LiveTableRef } from "../../src/document/types";
import type { AppDeps } from "../app";
import type { Cipher } from "../google/credentials";
import type { LiveConnector } from "../live/connector";
import { NO_CONNECTION, savedConnections } from "../live/savedConnections";
import { readPrivateKey, type SnowflakeClient } from "./client";
import { snowflakeBackend } from "./service";

export type SnowflakeDeps = { cipher: Cipher; client: SnowflakeClient };

/** `stored`: a blank key keeps the stored one. */
function readConnection(body: Record<string, unknown>, stored?: SnowflakeConnectionInput): SnowflakeConnectionValidation {
  const typed = typeof body.privateKey === "string" ? body.privateKey.trim() : "";
  const checked = validateSnowflakeConnection({ ...body, privateKey: typed || stored?.privateKey });
  if (!checked.ok || !typed) return checked;
  const key = readPrivateKey(typed, typeof body.passphrase === "string" ? body.passphrase : "");
  return key.ok ? { ok: true, connection: { ...checked.connection, privateKey: key.pem } } : key;
}

/** Null without a credentials key, which seals the connections. */
export function snowflakeConnector(deps: AppDeps): LiveConnector<LiveTableRef> | null {
  if (!deps.snowflake) return null;
  const { cipher, client } = deps.snowflake;
  const connections = savedConnections<SnowflakeConnectionInput>(deps, cipher, {
    connector: "snowflake",
    name: "Snowflake",
    parse(raw) {
      const parsed = validateSnowflakeConnection(raw as Record<string, unknown>);
      return parsed.ok ? parsed.connection : null;
    },
    read: readConnection,
    view: (details) => {
      const { account, user, warehouse, role, database } = details;
      return { label: snowflakeConnectionLabel(details), account, user, warehouse, role, database };
    },
    listTables: ({ details }) => client.listRelations(details),
    // Each statement is its own request, so nothing stays open.
    discard: async () => {},
    // Only Snowflake's own hosts are ever reached, so the dialog has no address rule to explain.
    privateNetworks: "allow",
  });

  return {
    id: "snowflake",
    backend: snowflakeBackend({ db: deps.db, connections, client }),
    rebindForbiddenMessage: "Only the person whose connection this Snowflake source uses can change its table or switch it to Live.",

    async readTarget(body, owner) {
      const { catalog, schema, table, connectionId } = body;
      if (!isLiveTableName(catalog) || !isLiveTableName(schema) || !isLiveTableName(table)) return { refusal: { status: 400, error: "Pick a database, a schema and a table or view." } };
      const stored = await connections.owned(connectionId, owner);
      return stored ? { connectionId: stored.id, target: { catalog, schema, table } } : { refusal: NO_CONNECTION };
    },

    async describe(bound) {
      const { fields, skipped } = await connections.setup(await connections.bound(bound), ({ details }) => client.describeRelation(details, bound.target));
      return { fields, rowCount: null, skipped };
    },

    preview: async (bound) => connections.setup(await connections.bound(bound), ({ details }) => client.preview(details, bound.target)),

    /** The connection's label names its account, so only its owner sees it. */
    async details({ connectionId, credentialOwner }, isOwner) {
      const stored = isOwner ? await connections.owned(connectionId, credentialOwner) : null;
      return stored ? { connection: snowflakeConnectionLabel(stored.details) } : {};
    },

    failure: connections.failure,
    routes: connections.routes,
  };
}
