/** Connecting to a database with one's own login: the routes the connect dialog uses, and their limits. */
import { Hono, type Context } from "hono";
import type { LiveRelation } from "../../src/data/liveSources";
import type { LiveSourceKind } from "../../src/document/types";
import type { AppBindings, AppDeps } from "../app";
import { createBigQueryRateLimiter } from "../bigquery/rateLimit";
import type { Cipher } from "../google/credentials";
import { credentialOwner, CROSS_SITE, crossSite } from "../routes/google";
import { ConnectionError, setupStatus } from "./connectionError";
import { createConnectionStore, type LiveConnection } from "./connections";
import type { BoundTo, Refusal } from "./connector";
import type { PrivateNetworks } from "./network";

export type ConnectionType<Details> = {
  connector: LiveSourceKind;
  /** The database's name, in messages and the log. */
  name: string;
  /** Opened details; null drops ones this version can't use. */
  parse(raw: unknown): Details | null;
  /** Checks what the dialog sent. `stored`: an edit that leaves a secret blank keeps the stored one. */
  read(body: Record<string, unknown>, stored?: Details): { ok: true; connection: Details } | { ok: false; error: string };
  /** What the owner's browser sees: never a secret. */
  view(details: Details): { label: string } & Record<string, unknown>;
  /** Connects, so it also says whether the details work. */
  listTables(connection: LiveConnection<Details>): Promise<LiveRelation[]>;
  /** Closes what is kept open under this `poolKey`. */
  discard(poolKey: string): Promise<void>;
  privateNetworks: PrivateNetworks;
};

/** Each setup call opens a connection to a host the caller chose: few enough that the server isn't a port scanner. */
const SETUP_LIMITS = { bindingPerMin: 30, bindingPerHour: 300, bindingMaxInFlight: 3, viewLinkPerMin: 30, viewLinkPerHour: 300 };

class SetupLimited extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("Too many connection attempts. Wait a moment and try again.");
    this.name = "SetupLimited";
  }
}

export const NO_CONNECTION = { status: 404, error: "That connection doesn't exist, or isn't yours.", code: "not_found" } as const satisfies Refusal;

export function savedConnections<Details>(deps: AppDeps, cipher: Cipher, type: ConnectionType<Details>) {
  type Connection = LiveConnection<Details>;
  const { db, settings, log } = deps;
  const { connector, name } = type;
  const nowFn = deps.now ?? (() => new Date());
  const store = createConnectionStore<Details>(db, cipher, connector, type.parse);
  const setupLimiter = createBigQueryRateLimiter(SETUP_LIMITS, () => nowFn().getTime());

  /** The caller's own connection, or null. */
  async function owned(id: unknown, owner: string): Promise<Connection | null> {
    const stored = typeof id === "string" ? await store.get(id) : null;
    return stored?.owner === owner ? stored : null;
  }

  /** The connection a binding runs on, only while it still belongs to whoever the binding says it does. */
  async function bound(binding: Pick<BoundTo<unknown>, "connectionId" | "credentialOwner">): Promise<Connection> {
    const stored = await owned(binding.connectionId, binding.credentialOwner);
    if (!stored) throw new ConnectionError("unavailable", `The saved ${name} connection for this table is gone or can't be read. Connect the table again.`);
    return stored;
  }

  /** Runs `use` on the owner's connection, at most a few at a time and a few dozen a minute per owner. */
  async function setup<T>(connection: Connection, use: (connection: Connection) => Promise<T>): Promise<T> {
    const slot = setupLimiter.acquire({ bindingKey: `owner:${connection.owner}` });
    if (!slot.ok) throw new SetupLimited(slot.retryAfterSeconds);
    try {
      return await use(connection);
    } finally {
      slot.release();
    }
  }

  function failure(c: Context<AppBindings>, error: unknown, what: string): Response {
    if (error instanceof SetupLimited) {
      c.header("retry-after", String(error.retryAfterSeconds));
      // oxlint-disable-next-line querycast/no-raw-error-to-client -- the one message SetupLimited has
      return c.json({ error: error.message, code: "rate_limited" }, 429);
    }
    if (!(error instanceof ConnectionError)) throw error;
    log.warn(`${name} ${what} failed (${error.kind}): ${error.detail ?? error.message}`);
    // oxlint-disable-next-line querycast/no-raw-error-to-client -- ConnectionError messages are ours; the database's text stays in the log
    return c.json({ error: error.message, code: error.kind }, setupStatus(error.kind));
  }

  const view = ({ id, details }: Connection) => ({ id, ...type.view(details) });
  const base = `/api/${connector}/connections`;
  const routes = new Hono<AppBindings>();
  routes.use(`/api/${connector}/*`, async (c, next) => {
    if (!credentialOwner(c.get("principal"))) return c.json({ error: "Unauthorized" }, 401);
    if (c.req.method !== "GET" && crossSite(c, settings.baseUrl)) return c.json(CROSS_SITE, 403);
    c.header("cache-control", "no-store");
    return next();
  });
  const ownerOf = (c: Context<AppBindings>) => credentialOwner(c.get("principal"))!;

  async function ownConnection(c: Context<AppBindings>): Promise<Connection | Response> {
    const { status, ...body } = NO_CONNECTION;
    return (await owned(c.req.param("id"), ownerOf(c))) ?? c.json(body, status);
  }

  /** Saves only details that connect, and answers with the tables they can read so the picker needs no second trip. */
  async function save(c: Context<AppBindings>, existing: Connection | null) {
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "Expected JSON body" }, 400);
    const parsed = type.read(body, existing?.details);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const owner = ownerOf(c);
    const trial: Connection = { id: "", owner, details: parsed.connection, poolKey: `trial:${owner}:${crypto.randomUUID()}` };
    try {
      const tables = await setup(trial, type.listTables);
      const stored = existing ? await store.update(existing, parsed.connection, nowFn()) : await store.create(owner, parsed.connection, nowFn());
      if (existing) void type.discard(existing.poolKey);
      return c.json({ connection: view(stored), tables }, existing ? 200 : 201);
    } catch (error) {
      return failure(c, error, "connect");
    } finally {
      await type.discard(trial.poolKey);
    }
  }

  routes.get(base, async (c) => c.json({ connections: (await store.list(ownerOf(c))).map(view), privateNetworks: type.privateNetworks }));
  routes.post(base, (c) => save(c, null));
  routes.put(`${base}/:id`, async (c) => {
    const stored = await ownConnection(c);
    return stored instanceof Response ? stored : save(c, stored);
  });
  routes.delete(`${base}/:id`, async (c) => {
    const stored = await ownConnection(c);
    if (stored instanceof Response) return stored;
    await store.delete(stored.id);
    void type.discard(stored.poolKey);
    return c.body(null, 204);
  });
  routes.get(`${base}/:id/tables`, async (c) => {
    const stored = await ownConnection(c);
    if (stored instanceof Response) return stored;
    try {
      return c.json({ tables: await setup(stored, type.listTables) });
    } catch (error) {
      return failure(c, error, "list tables");
    }
  });

  return { owned, bound, setup, failure, routes };
}

export type SavedConnections<Details> = ReturnType<typeof savedConnections<Details>>;
