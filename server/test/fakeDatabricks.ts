/**
 * A Databricks workspace's token and Statement Execution endpoints, as their documentation describes them, on a real
 * HTTP server. `answer` stands in for the warehouse. It proves the client, never the SQL: no warehouse runs here.
 */
import type { ClientOptions } from "../databricks/client";
import type { DatabricksConnectionInput } from "../../src/data/databricks";

export const FAKE_CONNECTION: DatabricksConnectionInput = {
  host: "dbc-fake.cloud.databricks.com",
  warehouseId: "1234567890abcdef",
  clientId: "1a2b3c4d-1234-5678-9abc-1a2b3c4d5e6f",
  clientSecret: "dose-fake-secret",
};

export type FakeColumn = [name: string, type: string];
export type FakeAnswer = {
  columns?: FakeColumn[];
  rows?: (string | null)[][];
  /** Rows in each chunk; all of them in one when absent. */
  chunkRows?: number;
  truncated?: boolean;
  /** Polls that find it still running. `Infinity`: until it is cancelled. */
  polls?: number;
  /** While it waits: `PENDING` as the warehouse starts. */
  waiting?: "PENDING" | "RUNNING";
  error?: { error_code: string; message: string };
};
export type FakeRequest = { method: string; path: string; scope: string | null; body: Record<string, unknown> };

type Statement = { answer: FakeAnswer; pollsLeft: number; cancelled: boolean };

export function createFakeDatabricks(answer: (sql: string) => FakeAnswer | Promise<FakeAnswer>) {
  const requests: FakeRequest[] = [];
  const tokens = new Map<string, string>();
  const statements = new Map<string, Statement>();
  const waiters: { path: RegExp; found: () => void }[] = [];
  let intercept: ((request: FakeRequest) => Response | undefined | Promise<Response | undefined>) | null = null;
  let issued = 0;
  let tokenSeconds = 3600;

  const failure = (status: number, error_code: string, message: string) => Response.json({ error_code, message }, { status });

  function chunk(id: string, { rows = [], chunkRows = rows.length || 1 }: FakeAnswer, index: number) {
    const offset = index * chunkRows;
    const data = rows.slice(offset, offset + chunkRows);
    const more = offset + chunkRows < rows.length;
    return {
      chunk_index: index,
      row_offset: offset,
      row_count: data.length,
      data_array: data,
      ...(more && { next_chunk_index: index + 1, next_chunk_internal_link: `/api/2.0/sql/statements/${id}/result/chunks/${index + 1}` }),
    };
  }

  function statementResponse(id: string, statement: Statement) {
    const { answer: a, pollsLeft, cancelled } = statement;
    if (cancelled) return { statement_id: id, status: { state: "CANCELED" } };
    if (pollsLeft > 0) return { statement_id: id, status: { state: a.waiting ?? "RUNNING" } };
    if (a.error) return { statement_id: id, status: { state: "FAILED", error: a.error } };
    const columns = (a.columns ?? []).map(([name, type], position) => ({ name, position, type_name: type.replace(/\(.*/, ""), type_text: type }));
    return {
      statement_id: id,
      status: { state: "SUCCEEDED" },
      manifest: { format: "JSON_ARRAY", schema: { column_count: columns.length, columns }, total_row_count: a.rows?.length ?? 0, truncated: a.truncated ?? false },
      result: chunk(id, a, 0),
    };
  }

  async function handle(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const raw = await request.text();
    if (pathname === "/oidc/v1/token") {
      const form = new URLSearchParams(raw);
      const seen = { method: request.method, path: pathname, scope: form.get("scope"), body: {} };
      requests.push(seen);
      const other = await intercept?.(seen);
      if (other) return other;
      const { clientId, clientSecret } = FAKE_CONNECTION;
      if (request.headers.get("authorization") !== `Basic ${btoa(`${clientId}:${clientSecret}`)}`) {
        return Response.json({ error: "invalid_client", error_description: "Client authentication failed" }, { status: 401 });
      }
      const token = `token-${++issued}`;
      tokens.set(token, form.get("scope") ?? "");
      return Response.json({ access_token: token, token_type: "Bearer", expires_in: tokenSeconds });
    }
    const scope = tokens.get(request.headers.get("authorization")?.replace("Bearer ", "") ?? "") ?? null;
    const seen = { method: request.method, path: pathname, scope, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
    requests.push(seen);
    const other = await intercept?.(seen);
    if (other) return other;
    if (scope === null) return failure(401, "UNAUTHENTICATED", "Token is expired or invalid");
    if (pathname === "/api/2.0/sql/statements" && request.method === "POST") {
      if (seen.body.warehouse_id !== FAKE_CONNECTION.warehouseId) return failure(400, "INVALID_PARAMETER_VALUE", `${String(seen.body.warehouse_id)} is not a valid endpoint id.`);
      const id = crypto.randomUUID();
      const given = await answer(String(seen.body.statement));
      const statement: Statement = { answer: given, pollsLeft: given.polls ?? 0, cancelled: false };
      statements.set(id, statement);
      return Response.json(statementResponse(id, statement));
    }
    // The documentation lists only starting a statement under the read-only scope.
    if (scope !== "sql") return failure(403, "PERMISSION_DENIED", "Provided token does not have required scopes: sql");
    const [, id = "", rest = ""] = /^\/api\/2\.0\/sql\/statements\/([^/]+)(\/.*)?$/.exec(pathname) ?? [];
    const statement = statements.get(id);
    if (!statement) return failure(404, "NOT_FOUND", "The statement was not found");
    if (rest === "/cancel") {
      if (statement.pollsLeft > 0) statement.cancelled = true;
      return Response.json({});
    }
    if (rest) return Response.json(chunk(id, statement.answer, Number(rest.split("/").at(-1))));
    if (statement.pollsLeft > 0) statement.pollsLeft -= 1;
    return Response.json(statementResponse(id, statement));
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const response = await handle(request);
      const { pathname } = new URL(request.url);
      for (const waiter of waiters.splice(0)) {
        if (waiter.path.test(pathname)) waiter.found();
        else waiters.push(waiter);
      }
      return response;
    },
  });

  return {
    /** Sends what is meant for the workspace here, with everything else about the request unchanged. */
    options: {
      fetch(url, init) {
        const { origin, pathname, search } = new URL(url);
        if (origin !== `https://${FAKE_CONNECTION.host}`) throw new Error(`The client called ${origin}`);
        return fetch(`http://127.0.0.1:${server.port}${pathname}${search}`, init);
      },
    } satisfies ClientOptions,
    requests,
    /** Answers instead of the workspace, when it returns something. */
    intercept(use: typeof intercept) {
      intercept = use;
    },
    expireTokens: () => tokens.clear(),
    setTokenSeconds(seconds: number) {
      tokenSeconds = seconds;
    },
    /** Resolves once the next request to `path` has its answer. */
    answered: (path: RegExp) => new Promise<void>((found) => void waiters.push({ path, found })),
    close: () => server.stop(true),
  };
}
