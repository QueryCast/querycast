/** Snowflake's SQL API on a local port. `fetch` stands in for the network: it sends every account's host here. */
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import type { SnowflakeFetch } from "../snowflake/client";

export type FakeResult = {
  columns: readonly (readonly [name: string, type: string])[];
  /** One list of rows per partition. */
  partitions: readonly (readonly (readonly (string | null)[])[])[];
};
/** `polls`: how often it answers "still running" first. `running`: until it is cancelled. */
export type FakeAnswer = FakeResult | { error: { status: number; code: string; sqlState?: string; message: string } } | { polls: number; then: FakeAnswer } | "running" | Response;

export type FakeStatement = { handle: string; sql: string; body: Record<string, unknown>; cancelled: boolean };

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const FAKE_PRIVATE_KEY = privateKey;
export const FAKE_CONNECTION = {
  account: "myorg-acct1",
  user: "reader",
  privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  warehouse: "wh",
  role: "",
  database: "",
};
const SUBJECT = "MYORG-ACCT1.READER";
const FINGERPRINT = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("base64");

export const table = (columns: FakeResult["columns"], ...rows: (string | null)[][]): FakeResult => ({ columns, partitions: [rows] });

/** Why a token is refused, as Snowflake's code, or null. */
function refusedToken(header: string | null): string | null {
  const [head = "", claims = "", signature = ""] = (header ?? "").replace(/^Bearer /, "").split(".");
  if (!verify("sha256", Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(signature, "base64url"))) return "390144";
  const { iss, sub, iat, exp } = JSON.parse(Buffer.from(claims, "base64url").toString()) as { iss: string; sub: string; iat: number; exp: number };
  if (sub !== SUBJECT || iss !== `${SUBJECT}.SHA256:${FINGERPRINT}` || exp - iat > 3600) return "390144";
  return exp * 1000 <= Date.now() ? "390114" : null;
}

const gzip = (body: object) =>
  new Response(Bun.gzipSync(JSON.stringify(body)), { headers: { "content-type": "application/json", "content-encoding": "gzip" } });

export function startFakeSnowflake(answer: (sql: string) => FakeAnswer) {
  const statements: FakeStatement[] = [];
  const answers = new Map<string, FakeAnswer>();
  const hosts = new Set<string>();
  const events = new EventTarget();
  const once = (name: string) => new Promise<void>((resolve) => events.addEventListener(name, () => resolve(), { once: true }));

  function reply(statement: FakeStatement, partition: number): Response {
    const { handle } = statement;
    const current = answers.get(handle)!;
    if (current instanceof Response) return current.clone() as Response;
    if (statement.cancelled) return Response.json({ code: "000604", sqlState: "57014", message: "SQL execution canceled", statementHandle: handle }, { status: 422 });
    if (current === "running" || "polls" in current) {
      if (current !== "running") answers.set(handle, current.polls > 1 ? { ...current, polls: current.polls - 1 } : current.then);
      return Response.json({ code: "333334", message: "Asynchronous execution in progress.", statementHandle: handle }, { status: 202 });
    }
    if ("error" in current) {
      const { status, ...body } = current.error;
      return Response.json({ ...body, statementHandle: handle }, { status });
    }
    const data = current.partitions[partition] ?? [];
    if (partition > 0) return gzip({ data });
    return gzip({
      code: "090001",
      statementHandle: handle,
      resultSetMetaData: {
        rowType: current.columns.map(([name, type]) => ({ name, type })),
        partitionInfo: current.partitions.map((rows) => ({ rowCount: rows.length })),
      },
      data,
    });
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const refused = refusedToken(request.headers.get("authorization"));
      if (refused) return Response.json({ code: refused, message: "JWT token is invalid." }, { status: 401 });
      if (request.headers.get("x-snowflake-authorization-token-type") !== "KEYPAIR_JWT") return Response.json({ code: "390101" }, { status: 401 });
      const [handle, action] = url.pathname.replace(/^\/api\/v2\/statements\/?/, "").split("/");
      if (!handle) {
        const body = (await request.json()) as Record<string, unknown>;
        const statement: FakeStatement = { handle: crypto.randomUUID(), sql: String(body.statement), body, cancelled: false };
        const first = answer(statement.sql);
        statements.push(statement);
        events.dispatchEvent(new Event("submitted"));
        // Submitted asynchronously, so even a quick statement is asked about once more.
        answers.set(statement.handle, first instanceof Response || first === "running" ? first : { polls: 1, then: first });
        return reply(statement, 0);
      }
      const statement = statements.find((s) => s.handle === handle);
      if (!statement) return Response.json({ code: "390404" }, { status: 404 });
      if (action === "cancel") {
        statement.cancelled = true;
        events.dispatchEvent(new Event(handle));
        return Response.json({ code: "000604", message: "successfully canceled", statementHandle: handle });
      }
      return reply(statement, Number(url.searchParams.get("partition") ?? 0));
    },
  });

  const fetchFake: SnowflakeFetch = (address, init) => {
    const url = new URL(address);
    hosts.add(url.origin);
    return fetch(`http://127.0.0.1:${server.port}${url.pathname}${url.search}`, init);
  };

  return {
    fetch: fetchFake,
    statements,
    /** The origins asked for. */
    hosts,
    async submitted(count: number): Promise<FakeStatement> {
      while (statements.length < count) await once("submitted");
      return statements[count - 1]!;
    },
    async cancelled(statement: FakeStatement): Promise<void> {
      if (!statement.cancelled) await once(statement.handle);
    },
    close: () => server.stop(true),
  };
}
