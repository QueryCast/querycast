import { afterEach, describe, expect, it } from "bun:test";
import { validateDatabricksConnection } from "../../src/data/databricks";
import { ConnectionError } from "../live/connectionError";
import { createFakeDatabricks, FAKE_CONNECTION, type FakeAnswer } from "../test/fakeDatabricks";
import { createDatabricksClient, MAX_ROWS } from "./client";

const open: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

function setup(answer: FakeAnswer | ((sql: string) => FakeAnswer), timeoutMs?: number) {
  const fake = createFakeDatabricks(typeof answer === "function" ? answer : () => answer);
  const client = createDatabricksClient({ ...fake.options, timeoutMs });
  open.push(fake.close, client.close);
  return { fake, client, run: (sql = "SELECT 1", connection = FAKE_CONNECTION) => client.run(JSON.stringify(connection), connection, sql) };
}

const failure = (work: Promise<unknown>) => work.then(() => { throw new Error("It succeeded"); }, (error: ConnectionError) => error);
const ONE = { columns: [["n", "INT"]], rows: [["1"]] } satisfies FakeAnswer;

describe("Databricks client", () => {
  it("decodes every type as a local source would return it", async () => {
    const { run } = setup({
      columns: [["i", "BIGINT"], ["d", "DECIMAL(12,2)"], ["f", "DOUBLE"], ["b", "BOOLEAN"], ["day", "DATE"], ["at", "TIMESTAMP"], ["civil", "TIMESTAMP_NTZ"], ["s", "STRING"]],
      rows: [
        ["-3", "2.50", "1.0E7", "true", "2024-02-29", "2024-03-10T07:30:00.500Z", "2024-02-29 23:59:59.123456", "12"],
        ["0", "0.00", "NaN", "false", "2024-01-01", "2024-03-10T02:30:00.000-05:00", "2024-02-29T00:00:00.000", ""],
        [null, null, "-Infinity", null, null, null, null, null],
      ],
    });
    expect(await run().result).toEqual({
      columns: ["i", "d", "f", "b", "day", "at", "civil", "s"],
      rows: [
        [-3, 2.5, 10_000_000, true, "2024-02-29", "2024-03-10T07:30:00.500", "2024-02-29T23:59:59.123", "12"],
        [0, 0, null, false, "2024-01-01", "2024-03-10T07:30:00", "2024-02-29T00:00:00", ""],
        [null, null, null, null, null, null, null, null],
      ],
    });
  });

  it("starts statements with a read-only token, and polls and reads chunks with another", async () => {
    const { fake, run } = setup({ columns: [["n", "INT"]], rows: [["1"], ["2"], ["3"]], chunkRows: 1, polls: 1, truncated: true });
    expect(await run().result).toEqual({ columns: ["n"], rows: [[1], [2], [3]], truncated: true });
    const calls = fake.requests.filter((r) => r.path.startsWith("/api/"));
    expect(calls.map((r) => [r.method, r.path.replace(/[0-9a-f-]{36}/, "id"), r.scope])).toEqual([
      ["POST", "/api/2.0/sql/statements", "sql:restricted-query"],
      ["GET", "/api/2.0/sql/statements/id", "sql"],
      ["GET", "/api/2.0/sql/statements/id/result/chunks/1", "sql"],
      ["GET", "/api/2.0/sql/statements/id/result/chunks/2", "sql"],
    ]);
    expect(calls[0]!.body).toMatchObject({ row_limit: MAX_ROWS, disposition: "INLINE", on_wait_timeout: "CONTINUE", warehouse_id: FAKE_CONNECTION.warehouseId });
  });

  it("shares a connection's tokens, and fetches new ones once when they are refused", async () => {
    const { fake, run } = setup(ONE);
    const minted = () => fake.requests.filter((r) => r.path === "/oidc/v1/token").length;
    await Promise.all([run().result, run().result]);
    expect(minted()).toBe(2);
    fake.expireTokens();
    expect((await run().result).rows).toEqual([[1]]);
    expect(minted()).toBe(3);

    fake.intercept(({ path }) => (path.startsWith("/api/") ? Response.json({ error_code: "UNAUTHENTICATED" }, { status: 401 }) : undefined));
    expect(await failure(run().result)).toMatchObject({ kind: "auth_failed" });
    expect(fake.requests.filter((r) => r.path.startsWith("/api/") && r.scope).length).toBeLessThanOrEqual(6);
  });

  it("doesn't reuse a token about to expire", async () => {
    const { fake, run } = setup(ONE);
    fake.setTokenSeconds(30);
    await run().result;
    const before = fake.requests.length;
    await run().result;
    expect(fake.requests.slice(before).filter((r) => r.path === "/oidc/v1/token").length).toBeGreaterThan(0);
  });

  it("cancels a running statement on Databricks", async () => {
    const { fake, run } = setup({ polls: Infinity });
    const polled = fake.answered(/statements\/[^/]+$/);
    const query = run();
    await polled;
    const cancelled = fake.answered(/\/cancel$/);
    query.cancel();
    expect(await failure(query.result)).toMatchObject({ kind: "cancelled" });
    await cancelled;
  });

  it.each([
    ["RUNNING", "took longer"],
    ["PENDING", "didn't start"],
  ] as const)("cancels a statement still %s at the time limit", async (waiting, message) => {
    const { fake, run } = setup({ polls: Infinity, waiting }, 100);
    const cancelled = fake.answered(/\/cancel$/);
    expect(await failure(run().result)).toMatchObject({ kind: "timeout", message: expect.stringContaining(message) });
    await cancelled;
  });

  it("cancels one whose first answer hadn't arrived yet, and every running one on close", async () => {
    const { fake, client, run } = setup({ polls: Infinity });
    const early = run();
    early.cancel();
    expect(await failure(early.result)).toMatchObject({ kind: "cancelled" });
    expect(fake.requests.some((r) => r.path === "/api/2.0/sql/statements")).toBe(false);

    const started = fake.answered(/statements$/);
    const query = run();
    const outcome = failure(query.result);
    await started;
    await client.close();
    expect(await outcome).toMatchObject({ kind: "cancelled" });
    expect(fake.requests.filter((r) => r.path.endsWith("/cancel"))).toHaveLength(1);
  });

  it.each([
    [{ error_code: "BAD_REQUEST", message: "[TABLE_OR_VIEW_NOT_FOUND] The table `a`.`b` cannot be found. SQLSTATE: 42P01" }, "not_found"],
    [{ error_code: "BAD_REQUEST", message: "[INSUFFICIENT_PERMISSIONS] Insufficient privileges: User does not have SELECT on Table 'a.b'. SQLSTATE: 42501" }, "no_access"],
    [{ error_code: "BAD_REQUEST", message: "Inline byte limit exceeded. Statements executed with disposition=INLINE can have a result size of at most 26214400 bytes." }, "too_large"],
    [{ error_code: "BAD_REQUEST", message: "[DIVIDE_BY_ZERO] Division by zero. == SQL (line 1) == WHERE x = 'PERMISSION_DENIED'" }, "invalid_query"],
    [{ error_code: "TEMPORARILY_UNAVAILABLE", message: "Try later" }, "busy"],
  ] as const)("reports a failed statement %o in our own words", async (error, kind) => {
    const { run } = setup({ error });
    const thrown = await failure(run().result);
    expect(thrown.kind).toBe(kind);
    expect(thrown.message).not.toContain(error.message.slice(0, 20));
    expect(thrown.detail).toContain(error.message.slice(0, 20));
  });

  it("tells a wrong secret, a missing scope and a missing warehouse apart", async () => {
    const { fake, run } = setup(ONE);
    const wrong = await failure(run("SELECT 1", { ...FAKE_CONNECTION, clientSecret: "dose-wrong" }).result);
    expect(wrong).toMatchObject({ kind: "auth_failed", message: expect.stringContaining("client ID or secret") });
    expect(`${wrong.message} ${wrong.detail}`).not.toContain("dose-wrong");
    expect(await failure(run("SELECT 1", { ...FAKE_CONNECTION, warehouseId: "0000" }).result)).toMatchObject({ kind: "unavailable" });

    const { fake: scoped, run: runScoped } = setup(ONE);
    scoped.intercept(({ path, scope }) => (path === "/oidc/v1/token" && scope === "sql" ? Response.json({ error: "invalid_scope" }, { status: 400 }) : undefined));
    expect(await failure(runScoped().result)).toMatchObject({ kind: "auth_failed", message: expect.stringContaining("sql scope") });
    expect(scoped.requests.some((r) => r.path.startsWith("/api/"))).toBe(false);
    expect(fake.requests.length).toBeGreaterThan(0);
  });

  it("refuses anything but one of its own SELECTs", async () => {
    const { fake, run } = setup(ONE);
    expect(await failure(run("DROP TABLE t").result)).toMatchObject({ kind: "invalid_query" });
    expect(fake.requests).toHaveLength(0);
  });
});

describe("a hostile workspace", () => {
  const statement = (extra: object) => Response.json({ statement_id: "s1", status: { state: "SUCCEEDED" }, manifest: { schema: { columns: [{ name: "n", type_text: "INT" }] } }, ...extra });
  const onStart = (respond: () => Response) => ({ path }: { path: string }) => (path === "/api/2.0/sql/statements" ? respond() : undefined);

  it("can't send the secret or a token elsewhere", async () => {
    const elsewhere: string[] = [];
    const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => (elsewhere.push(request.url), new Response("{}")) });
    open.push(() => other.stop(true));
    const redirect = () => new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${other.port}/` } });
    for (const target of ["/oidc/v1/token", "/api/2.0/sql/statements"]) {
      const { fake, run } = setup(ONE);
      fake.intercept(({ path }) => (path === target ? redirect() : undefined));
      expect(await failure(run().result)).toMatchObject({ kind: "unreachable" });
    }
    expect(elsewhere).toEqual([]);
  });

  it("is cut off once it sends more than one result may take", async () => {
    const { fake, run } = setup(ONE);
    let sent = 0;
    fake.intercept(onStart(() => new Response(new ReadableStream({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(64 * 1024).fill(0x20));
      },
    }))));
    expect(await failure(run().result)).toMatchObject({ kind: "too_large" });
    expect(sent).toBeLessThan(2_000);
  });

  it("can't fill memory with empty rows", async () => {
    const { fake, run } = setup(ONE);
    fake.intercept(onStart(() => new Response(`{"status":{"state":"SUCCEEDED"},"result":{"data_array":[${"[],".repeat(500_000)}[]]}}`)));
    expect(await failure(run().result)).toMatchObject({ kind: "too_large" });
  });

  it("can't exceed the row cap, loop over chunks, or name a path to call", async () => {
    const { fake, run } = setup(ONE);
    fake.intercept(onStart(() => statement({ result: { data_array: Array.from({ length: MAX_ROWS + 5 }, () => ["1"]) } })));
    const capped = await run().result;
    expect(capped.rows).toHaveLength(MAX_ROWS);
    expect(capped.truncated).toBe(true);

    fake.intercept(({ path }) => (path.includes("statements") ? statement({ result: { data_array: [], next_chunk_index: 0 } }) : undefined));
    expect(await failure(run().result)).toMatchObject({ kind: "unreachable" });

    fake.intercept(onStart(() => Response.json({ statement_id: "../../../preview/scim/v2/Me", status: { state: "RUNNING" } })));
    fake.requests.length = 0;
    expect(await failure(run().result)).toMatchObject({ kind: "unreachable" });
    expect(fake.requests.map((r) => r.path)).toEqual(["/api/2.0/sql/statements"]);
  });

  it("can't pass off part of a result as all of it", async () => {
    const { fake, run } = setup(ONE);
    fake.intercept(onStart(() => statement({ manifest: { total_row_count: 3, schema: { columns: [{ name: "n", type_text: "INT" }] } }, result: { data_array: [["1"]] } })));
    expect(await failure(run().result)).toMatchObject({ kind: "unreachable" });
  });
});

it("accepts only Databricks workspaces, and takes a pasted URL and warehouse path", () => {
  const read = (extra: object) => validateDatabricksConnection({ ...FAKE_CONNECTION, ...extra });
  expect(read({ host: "https://Dbc-Fake.cloud.databricks.com/?o=1", warehouseId: "/sql/1.0/warehouses/1234567890abcdef" })).toEqual({ ok: true, connection: FAKE_CONNECTION });
  for (const host of ["adb-5555555555555555.19.azuredatabricks.net", "1234567890123456.7.gcp.databricks.com"]) expect(read({ host })).toMatchObject({ ok: true });
  for (const host of [
    "cloud.databricks.com.evil.com", "evilcloud.databricks.com", "evil.com/x.cloud.databricks.com", "evil.com#.cloud.databricks.com", "a@evil.com",
    "dbc-fake.cloud.databricks.com:8443", "x@dbc-fake.cloud.databricks.com", "http://dbc-fake.cloud.databricks.com", "127.0.0.1", "xazuredatabricks.net", "dbc-fake.cloud.databricks.com.",
  ]) {
    expect({ host, ok: read({ host }).ok }).toEqual({ host, ok: false });
  }
});
