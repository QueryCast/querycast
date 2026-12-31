import type { LiveRelation } from "../data/liveSources";
import type { LiveSourceKind } from "../document/types";
import { callServer, serverFailure, type ServerFailure } from "./liveBindings";
import type { BindingStatusDeps } from "./sheetBindings";

/** A connection the signed-in person saved. The server never sends its secret back. */
export type SavedConnection<Details> = { id: string; label: string; details: Details };

/** `kind`'s connections; `read` takes its own details out of what the server sent. */
export type ConnectionSource<Details> = { kind: LiveSourceKind; read: (raw: Record<string, unknown>) => Details };

type Deps = Pick<BindingStatusDeps, "fetch">;

const urlOf = (kind: LiveSourceKind, id?: string) => `/api/${kind}/connections${id === undefined ? "" : `/${encodeURIComponent(id)}`}`;

function readConnection<Details>(source: ConnectionSource<Details>, raw: unknown): SavedConnection<Details> | null {
  const c = raw as Record<string, unknown> | null | undefined;
  if (!c || typeof c.id !== "string" || typeof c.label !== "string") return null;
  return { id: c.id, label: c.label, details: source.read(c) };
}

function readRelations(raw: unknown): LiveRelation[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const r = item as Partial<LiveRelation> | null;
    if (!r || typeof r.schema !== "string" || typeof r.name !== "string") return [];
    return [{ ...(typeof r.catalog === "string" && { catalog: r.catalog }), schema: r.schema, name: r.name, kind: r.kind === "view" ? "view" : "table" } as const];
  });
}

export async function listConnections<Details>(
  deps: Deps,
  source: ConnectionSource<Details>,
): Promise<{ ok: true; connections: SavedConnection<Details>[]; privateNetworks: "allow" | "deny" } | ServerFailure> {
  const res = await callServer(deps, "GET", urlOf(source.kind));
  if (res?.status !== 200 || !Array.isArray(res.json?.connections)) return serverFailure(res);
  return {
    ok: true,
    connections: res.json.connections.map((raw) => readConnection(source, raw)).filter((c) => c !== null),
    privateNetworks: res.json.privateNetworks === "deny" ? "deny" : "allow",
  };
}

/** Connects first: the server saves only a connection that works, and answers with the tables it can read. */
export async function saveConnection<Details>(
  deps: Deps,
  source: ConnectionSource<Details>,
  request: object,
  id?: string,
): Promise<{ ok: true; connection: SavedConnection<Details>; tables: LiveRelation[] } | ServerFailure> {
  const res = await callServer(deps, id === undefined ? "POST" : "PUT", urlOf(source.kind, id), request);
  const connection = readConnection(source, res?.json?.connection);
  if (!res || (res.status !== 200 && res.status !== 201) || !connection) return serverFailure(res);
  return { ok: true, connection, tables: readRelations(res.json?.tables) };
}

export async function deleteConnection(deps: Deps, kind: LiveSourceKind, id: string): Promise<{ ok: true } | ServerFailure> {
  const res = await callServer(deps, "DELETE", urlOf(kind, id));
  return res?.status === 204 ? { ok: true } : serverFailure(res);
}

export async function listConnectionTables(deps: Deps, kind: LiveSourceKind, id: string): Promise<{ ok: true; tables: LiveRelation[] } | ServerFailure> {
  const res = await callServer(deps, "GET", `${urlOf(kind, id)}/tables`);
  if (res?.status !== 200 || !Array.isArray(res.json?.tables)) return serverFailure(res);
  return { ok: true, tables: readRelations(res.json.tables) };
}
