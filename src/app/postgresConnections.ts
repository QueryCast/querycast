import type { PostgresConnectionInput, PostgresSslMode } from "../data/postgres";
import { callServer, serverFailure, type ServerFailure } from "./liveBindings";
import type { BindingStatusDeps } from "./sheetBindings";

/** A connection the signed-in person saved. The server never sends its password back. */
export type PostgresConnection = {
  id: string;
  label: string;
  host: string;
  port: number;
  database: string;
  user: string;
  sslmode: PostgresSslMode;
};

export type PostgresRelation = { schema: string; name: string; kind: "table" | "view" };

/** Either a connection URL, or the parts; a blank password on an edit keeps the stored one. */
export type PostgresConnectionRequest = { url: string } | PostgresConnectionInput;

type Deps = Pick<BindingStatusDeps, "fetch">;

const enc = encodeURIComponent;

function readConnection(raw: unknown): PostgresConnection | null {
  const c = raw as Partial<PostgresConnection> | null;
  if (!c || typeof c.id !== "string" || typeof c.label !== "string") return null;
  return {
    id: c.id,
    label: c.label,
    host: String(c.host ?? ""),
    port: typeof c.port === "number" ? c.port : 5432,
    database: String(c.database ?? ""),
    user: String(c.user ?? ""),
    sslmode: c.sslmode === "disable" || c.sslmode === "verify-full" ? c.sslmode : "require",
  };
}

function readRelations(raw: unknown): PostgresRelation[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const r = item as Partial<PostgresRelation> | null;
    return r && typeof r.schema === "string" && typeof r.name === "string" ? [{ schema: r.schema, name: r.name, kind: r.kind === "view" ? "view" : "table" } as const] : [];
  });
}

export async function listPostgresConnections(deps: Deps): Promise<{ ok: true; connections: PostgresConnection[]; privateNetworks: "allow" | "deny" } | ServerFailure> {
  const res = await callServer(deps, "GET", "/api/postgres/connections");
  if (res?.status !== 200 || !Array.isArray(res.json?.connections)) return serverFailure(res);
  return {
    ok: true,
    connections: res.json.connections.map(readConnection).filter((c): c is PostgresConnection => c !== null),
    privateNetworks: res.json.privateNetworks === "deny" ? "deny" : "allow",
  };
}

export type SavedPostgresConnection = { ok: true; connection: PostgresConnection; tables: PostgresRelation[] };

/** Connects first: the server saves only a connection that works, and answers with the tables it can read. */
export async function savePostgresConnection(deps: Deps, request: PostgresConnectionRequest, id?: string): Promise<SavedPostgresConnection | ServerFailure> {
  const res = await callServer(deps, id ? "PUT" : "POST", id ? `/api/postgres/connections/${enc(id)}` : "/api/postgres/connections", request);
  const connection = readConnection(res?.json?.connection);
  if (!res || (res.status !== 200 && res.status !== 201) || !connection) return serverFailure(res);
  return { ok: true, connection, tables: readRelations(res.json?.tables) };
}

export async function deletePostgresConnection(deps: Deps, id: string): Promise<{ ok: true } | ServerFailure> {
  const res = await callServer(deps, "DELETE", `/api/postgres/connections/${enc(id)}`);
  return res?.status === 204 ? { ok: true } : serverFailure(res);
}

export async function listPostgresTables(deps: Deps, id: string): Promise<{ ok: true; tables: PostgresRelation[] } | ServerFailure> {
  const res = await callServer(deps, "GET", `/api/postgres/connections/${enc(id)}/tables`);
  if (res?.status !== 200 || !Array.isArray(res.json?.tables)) return serverFailure(res);
  return { ok: true, tables: readRelations(res.json.tables) };
}
