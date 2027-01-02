import { afterEach, describe, expect, it } from "vitest";
import { FAKE_CONNECTION, FAKE_PRIVATE_KEY, startFakeSnowflake, table, type FakeAnswer } from "../test/fakeSnowflake";
import { createSnowflakeClient, readPrivateKey } from "./client";

const open: ReturnType<typeof startFakeSnowflake>[] = [];
afterEach(() => Promise.all(open.splice(0).map((fake) => fake.close())));

function start(answer: FakeAnswer | ((sql: string) => FakeAnswer)) {
  const fake = startFakeSnowflake(typeof answer === "function" ? answer : () => answer);
  open.push(fake);
  return { fake, client: createSnowflakeClient(fake.fetch) };
}

const failureOf = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error);

describe("Snowflake's SQL API", () => {
  it("waits for a statement, reads every partition and decodes its values", async () => {
    const { fake, client } = start({
      polls: 2,
      then: {
        columns: [["D0", "date"], ["AT", "timestamp_tz"], ["CIVIL", "timestamp_ntz"], ["CLOCK", "time"], ["M0", "fixed"], ["M1", "real"], ["OK", "boolean"], ["D1", "text"]],
        partitions: [
          [["19783", "1709251199.500000000 1500", "1709164800.000000000", "82919.000000000", "12.50", "NaN", "true", 'a "b", [c]\\']],
          [["-1", "-0.500000000 960", "-86400.000000000", "0.000000000", "-3", "1e3", "false", null]],
          [[null, null, null, null, null, null, null, ""]],
        ],
      },
    });
    const result = await client.run(FAKE_CONNECTION, "SELECT 1").result;
    expect(result.columns).toEqual(["d0", "at", "civil", "clock", "m0", "m1", "ok", "d1"]);
    expect(result.rows).toEqual([
      ["2024-03-01", "2024-02-29T23:59:59.500", "2024-02-29T00:00:00", "23:01:59", 12.5, null, true, 'a "b", [c]\\'],
      ["1969-12-31", "1969-12-31T23:59:59.500", "1969-12-31T00:00:00", "00:00:00", -3, 1000, false, null],
      [null, null, null, null, null, null, null, ""],
    ]);
    expect(result.truncated).toBeUndefined();
    expect([...fake.hosts]).toEqual(["https://myorg-acct1.snowflakecomputing.com"]);
    expect(fake.statements[0]!.body).toEqual({
      statement: "SELECT 1",
      timeout: 60,
      warehouse: "WH",
      parameters: { timezone: "UTC", rows_per_resultset: 10_001, multi_statement_count: "1", query_tag: "querycast" },
    });
  });

  it("stops the statement in Snowflake when it is cancelled, even before Snowflake has named it", async () => {
    const { fake, client } = start("running");
    const early = client.run(FAKE_CONNECTION, "SELECT 1");
    early.cancel();
    expect(await failureOf(early.result)).toMatchObject({ kind: "cancelled" });
    await fake.cancelled(await fake.submitted(1));

    const late = client.run(FAKE_CONNECTION, "SELECT 2");
    const statement = await fake.submitted(2);
    late.cancel();
    expect(await failureOf(late.result)).toMatchObject({ kind: "cancelled" });
    await fake.cancelled(statement);
  });

  it("only sends a SELECT", () => {
    const { client } = start("running");
    for (const sql of ["DELETE FROM t", "CALL p()", "; SELECT 1", "EXECUTE IMMEDIATE 'x'"]) expect(() => client.run(FAKE_CONNECTION, sql)).toThrow("Only a SELECT");
  });

  it("refuses a key Snowflake doesn't know, and a token it calls expired", async () => {
    const { client } = start(table([["A", "fixed"]], ["1"]));
    const other = readPrivateKey(FAKE_PRIVATE_KEY.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "secret" }).toString(), "secret");
    expect(other).toEqual({ ok: true, pem: FAKE_CONNECTION.privateKey });
    expect(readPrivateKey(FAKE_PRIVATE_KEY.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "secret" }).toString(), "wrong")).toMatchObject({ ok: false });
    expect(await failureOf(client.run({ ...FAKE_CONNECTION, user: "someone" }, "SELECT 1").result)).toMatchObject({ kind: "auth_failed" });
    const expired = start({ polls: 1, then: { error: { status: 401, code: "390114", message: "Authentication token has expired." } } });
    expect(await failureOf(expired.client.run(FAKE_CONNECTION, "SELECT 1").result)).toMatchObject({ kind: "auth_failed" });
  });

  it("names what went wrong in its own words, and keeps Snowflake's for the log", async () => {
    const cases = [
      [422, "002003", "02000", "not_found"],
      [422, "003001", "42501", "no_access"],
      [422, "001003", "42000", "invalid_query"],
      [422, "000606", "57P03", "unavailable"],
      [422, "090073", "57014", "unavailable"],
      [408, "000630", "57014", "timeout"],
      [422, "000604", "57014", "cancelled"],
      [429, "", "", "busy"],
      [503, "", "", "unreachable"],
    ] as const;
    await Promise.all(
      cases.map(async ([status, code, sqlState, kind]) => {
        const { client } = start(status === 429 ? Response.json({ code: "390000", message: "SECRET_TABLE" }, { status }) : { error: { status, code, sqlState, message: "SECRET_TABLE" } });
        const error = (await failureOf(client.run(FAKE_CONNECTION, "SELECT 1").result)) as Error;
        expect(error).toMatchObject({ kind, detail: expect.stringContaining("SECRET_TABLE") });
        expect(error.message).not.toContain("SECRET_TABLE");
      }),
    );
  });

  it("doesn't trust the answers: a redirect, a page, an endless body, extra rows", async () => {
    const run = (answer: FakeAnswer) => failureOf(start(answer).client.run(FAKE_CONNECTION, "SELECT 1").result);
    expect(await run(new Response(null, { status: 307, headers: { location: "https://evil.example/" } }))).toMatchObject({ kind: "error" });
    expect(await run(new Response("<html>"))).toMatchObject({ kind: "error" });
    const bomb = Bun.gzipSync(new Uint8Array(40 * 1024 * 1024).fill(0x20));
    expect(await run(new Response(bomb, { headers: { "content-encoding": "gzip" } }))).toMatchObject({ kind: "too_large" });
    // Under 32 MB on the wire, but a list per cell once read.
    expect(await run(new Response(`{"data":[${"[1],".repeat(1_200_000)}[1]]}`))).toMatchObject({ kind: "too_large" });

    const { client } = start({ columns: [["A", "fixed"]], partitions: Array.from({ length: 4 }, () => Array.from({ length: 4_000 }, () => ["1"])) });
    const result = await client.run(FAKE_CONNECTION, "SELECT 1").result;
    expect(result).toMatchObject({ truncated: true });
    expect(result.rows).toHaveLength(10_000);
  });
});
