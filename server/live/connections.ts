/** Servers people connected with their own login. Each belongs to a person, sealed with the credentials key. */
import { randomBytes } from "node:crypto";
import type { Db, LiveConnectionsTable } from "../db/schema";
import type { Cipher } from "../google/credentials";
import { nextRevision } from "./bindings";

export type LiveConnection<Details> = {
  id: string;
  owner: string;
  details: Details;
  /** Changes whenever the details do, so a pool keyed by it never outlives them. */
  poolKey: string;
};

/**
 * Bound to the connector, the owner and the row, so a sealed secret copied onto another doesn't open. Stored secrets
 * depend on this exact text: changing it locks everyone out of their connections.
 */
const connectionAad = (connector: string, owner: string, id: string) => `querycast-${connector}:${owner.length}:${owner}:${id}`;

/** `parse` checks opened details; null drops a connection this version can't use. */
export function createConnectionStore<Details>(db: Db, cipher: Cipher, connector: string, parse: (raw: unknown) => Details | null) {
  const seal = (owner: string, id: string, details: Details) => cipher.encrypt(JSON.stringify(details), connectionAad(connector, owner, id));

  function open(row: LiveConnectionsTable): LiveConnection<Details> | null {
    try {
      const details = parse(JSON.parse(cipher.decrypt(row.secret, connectionAad(connector, row.owner, row.id))));
      return details && { id: row.id, owner: row.owner, details, poolKey: `${row.id}:${row.updated_at}` };
    } catch {
      return null;
    }
  }

  return {
    async list(owner: string): Promise<LiveConnection<Details>[]> {
      const rows = await db
        .selectFrom("live_connections")
        .selectAll()
        .where("connector", "=", connector)
        .where("owner", "=", owner)
        .orderBy("created_at")
        .execute();
      return rows.map(open).filter((c): c is LiveConnection<Details> => c !== null);
    },

    /** Null when it doesn't exist, or can't be opened with this server's key. */
    async get(id: string): Promise<LiveConnection<Details> | null> {
      const row = await db.selectFrom("live_connections").selectAll().where("connector", "=", connector).where("id", "=", id).executeTakeFirst();
      return row ? open(row) : null;
    },

    async create(owner: string, details: Details, now: Date): Promise<LiveConnection<Details>> {
      const id = randomBytes(12).toString("base64url");
      const at = now.toISOString();
      await db.insertInto("live_connections").values({ id, connector, owner, secret: seal(owner, id, details), created_at: at, updated_at: at }).execute();
      return { id, owner, details, poolKey: `${id}:${at}` };
    },

    /** Every binding on it starts a new revision, so rows cached from the old details stop being served. */
    async update(existing: LiveConnection<Details>, details: Details, now: Date): Promise<LiveConnection<Details>> {
      const at = now.toISOString();
      await db.transaction().execute(async (trx) => {
        await trx
          .updateTable("live_connections")
          .set({ secret: seal(existing.owner, existing.id, details), updated_at: at })
          .where("id", "=", existing.id)
          .execute();
        await trx
          .updateTable("live_bindings")
          .set((eb) => ({ revision: nextRevision(eb), last_error_reason: null, last_error_at: null, updated_at: at }))
          .where("connection_id", "=", existing.id)
          .execute();
      });
      return { ...existing, details, poolKey: `${existing.id}:${at}` };
    },

    /** Its bindings and their cached results go with it, through foreign keys. */
    async delete(id: string): Promise<void> {
      await db.deleteFrom("live_connections").where("id", "=", id).execute();
    },
  };
}

export type ConnectionStore<Details> = ReturnType<typeof createConnectionStore<Details>>;

/** Someone leaving a workspace leaves their bindings there; someone deleting their account takes their connections too. */
export async function deleteLiveSourcesOf(trx: Db, owner: string, opts: { workspaceId?: string } = {}): Promise<void> {
  let bindings = trx.deleteFrom("live_bindings").where("credential_owner", "=", owner);
  if (opts.workspaceId !== undefined) {
    bindings = bindings.where("report_id", "in", trx.selectFrom("reports").select("id").where("workspace_id", "=", opts.workspaceId));
  }
  await bindings.execute();
  if (opts.workspaceId === undefined) await trx.deleteFrom("live_connections").where("owner", "=", owner).execute();
}
