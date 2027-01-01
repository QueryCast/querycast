/** PostgreSQL's setup: what a connection holds, and reading a table with it. */
import { X509Certificate } from "node:crypto";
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

/** Room for a cloud provider's bundle of every region's authorities. */
const MAX_CA_CERT_LENGTH = 256 * 1024;

/** Only the certificates in a PEM file, so a private key pasted along with them is never stored. Null when one can't be read. */
function readCaCert(pem: string): string | null {
  const certificates = pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g);
  // A block without its end was cut off when it was copied.
  if (!certificates || certificates.length !== pem.split("-----BEGIN CERTIFICATE-----").length - 1) return null;
  try {
    for (const certificate of certificates) new X509Certificate(certificate);
  } catch {
    return null;
  }
  return certificates.join("\n");
}

/** `stored`: a blank password, or a missing SSL mode or CA certificate, keeps the stored one. A blank CA certificate removes it. */
export function readConnection(body: Record<string, unknown>, stored?: PostgresConnectionInput): PostgresConnectionValidation {
  const { caCert: sentCaCert, ...login } = body;
  const password = typeof login.password === "string" && login.password !== "" ? login.password : (stored?.password ?? "");
  const url = typeof login.url === "string" ? login.url.trim() : "";
  const parsed = url
    ? parsePostgresUrl(url, stored?.sslmode)
    : validatePostgresConnection({ ...(stored && { sslmode: stored.sslmode }), ...login, password });
  if (!parsed.ok) return parsed;
  // Providers hand out URLs with sslmode=require, which would silently stop checking a saved certificate too.
  if (parsed.connection.sslmode !== "verify-full" && (sentCaCert ?? (url && stored?.caCert))) {
    return { ok: false, error: "A CA certificate is only used when the certificate is verified. End the connection URL with ?sslmode=verify-full, or remove the CA certificate." };
  }
  if (sentCaCert === undefined) return { ok: true, connection: { ...parsed.connection, ...(stored?.caCert && { caCert: stored.caCert }) } };
  if (sentCaCert === "") return parsed;
  if (typeof sentCaCert === "string" && sentCaCert.length > MAX_CA_CERT_LENGTH) return { ok: false, error: "The CA certificate must be smaller than 256 KB." };
  const caCert = typeof sentCaCert === "string" ? readCaCert(sentCaCert) : null;
  if (!caCert) return { ok: false, error: "That CA certificate couldn't be read. It must be a PEM file, which starts with -----BEGIN CERTIFICATE-----." };
  return { ok: true, connection: { ...parsed.connection, caCert } };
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
      const { host, port, database, user, sslmode, caCert } = details;
      return { label: postgresConnectionLabel(details), host, port, database, user, sslmode, hasCaCert: Boolean(caCert) };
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
