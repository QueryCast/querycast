import { describe, expect, it } from "vitest";
import { GoogleError } from "../google/google";
import { BigQueryError, createBigQueryApi } from "./client";
import { decodeBigQueryRows, decodeBigQueryValue, fieldsFromBigQuerySchema, type BigQuerySchemaField } from "./schema";

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

describe("BigQuery schema mapping & value decoding", () => {
  it("maps supported BigQuery types to QueryCast fields with normalized nativeType and reports skipped columns", () => {
    const schema: BigQuerySchemaField[] = [
      { name: "order_date", type: "DATE" },
      { name: "created_at", type: "TIMESTAMP", description: "UTC timestamp" },
      { name: "local_dt", type: "DATETIME" },
      { name: "region", type: "STRING" },
      { name: "qty", type: "INTEGER" },
      { name: "revenue", type: "FLOAT" },
      { name: "tax", type: "NUMERIC" },
      { name: "active", type: "BOOLEAN" },
      { name: "tags", type: "STRING", mode: "REPEATED" },
      { name: "meta", type: "RECORD", fields: [{ name: "a", type: "STRING" }] },
      { name: "geo", type: "GEOGRAPHY" },
      { name: "raw_bytes", type: "BYTES" },
      { name: "payload", type: "JSON" },
      { name: "span", type: "INTERVAL" },
    ];

    const { fields, skipped } = fieldsFromBigQuerySchema(schema);
    expect(fields).toEqual([
      { id: "order_date", sourceName: "order_date", name: "order_date", type: "date", role: "dimension", nativeType: "DATE" },
      { id: "created_at", sourceName: "created_at", name: "created_at", type: "date", role: "dimension", nativeType: "TIMESTAMP", description: "UTC timestamp" },
      { id: "local_dt", sourceName: "local_dt", name: "local_dt", type: "date", role: "dimension", nativeType: "DATETIME" },
      { id: "region", sourceName: "region", name: "region", type: "text", role: "dimension", nativeType: "STRING" },
      { id: "qty", sourceName: "qty", name: "qty", type: "number", role: "metric", nativeType: "INT64", defaultAgg: "sum" },
      { id: "revenue", sourceName: "revenue", name: "revenue", type: "number", role: "metric", nativeType: "FLOAT64", defaultAgg: "sum" },
      { id: "tax", sourceName: "tax", name: "tax", type: "number", role: "metric", nativeType: "NUMERIC", defaultAgg: "sum" },
      { id: "active", sourceName: "active", name: "active", type: "boolean", role: "dimension", nativeType: "BOOL" },
    ]);
    expect(skipped).toEqual([
      { name: "tags", type: "ARRAY<STRING>" },
      { name: "meta", type: "RECORD" },
      { name: "geo", type: "GEOGRAPHY" },
      { name: "raw_bytes", type: "BYTES" },
      { name: "payload", type: "JSON" },
      { name: "span", type: "INTERVAL" },
    ]);
  });

  it("decodes BOOL, numeric types, TIMESTAMP epoch seconds, DATETIME, DATE, STRING, and NULL accurately", () => {
    expect(decodeBigQueryValue("true", { name: "b", type: "BOOL" })).toBe(true);
    expect(decodeBigQueryValue("false", { name: "b", type: "BOOLEAN" })).toBe(false);
    expect(decodeBigQueryValue("42", { name: "i", type: "INT64" })).toBe(42);
    expect(decodeBigQueryValue("-7", { name: "i", type: "INTEGER" })).toBe(-7);
    expect(decodeBigQueryValue("3.14", { name: "f", type: "FLOAT64" })).toBe(3.14);
    expect(decodeBigQueryValue("99.95", { name: "n", type: "NUMERIC" })).toBe(99.95);
    expect(decodeBigQueryValue("12345.6789", { name: "bn", type: "BIGNUMERIC" })).toBe(12345.6789);
    // Epoch seconds string (default BigQuery REST v2)
    expect(decodeBigQueryValue("1704067200", { name: "ts", type: "TIMESTAMP" })).toBe("2024-01-01T00:00:00");
    expect(decodeBigQueryValue("1.7040672E9", { name: "ts", type: "TIMESTAMP" })).toBe("2024-01-01T00:00:00");
    expect(decodeBigQueryValue("1704067200.5", { name: "ts", type: "TIMESTAMP" })).toBe("2024-01-01T00:00:00.500");
    expect(decodeBigQueryValue("2024-01-02 03:04:05.123456", { name: "dt", type: "DATETIME" })).toBe("2024-01-02T03:04:05.123");
    expect(decodeBigQueryValue("2024-01-02", { name: "d", type: "DATE" })).toBe("2024-01-02");
    expect(decodeBigQueryValue("APAC", { name: "s", type: "STRING" })).toBe("APAC");
    expect(decodeBigQueryValue(null, { name: "x", type: "INT64" })).toBeNull();
    expect(decodeBigQueryValue(undefined, { name: "x", type: "BOOL" })).toBeNull();
  });

  it("decodes rows with column subset indices without shifting skipped columns", () => {
    const schema: BigQuerySchemaField[] = [
      { name: "region", type: "STRING" },
      { name: "tags", type: "STRING", mode: "REPEATED" },
      { name: "revenue", type: "INT64" },
    ];
    const decoded = decodeBigQueryRows(
      [{ f: [{ v: "EMEA" }, { v: [{ v: "vip" }] }, { v: "250" }] }],
      schema,
      [0, 2],
    );
    expect(decoded).toEqual({ columns: ["region", "revenue"], rows: [["EMEA", 250]] });
  });
});

describe("createBigQueryApi REST client", () => {
  it("getTable reads metadata, maps fields, and rejects unsupported table types", async () => {
    const calls: string[] = [];
    const bq = createBigQueryApi({
      fetch: async (url, init) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        expect((init?.headers as Record<string, string> | undefined)?.authorization).toBe("Bearer ya29.tok");
        if (url.endsWith("/tables/my_model")) {
          return jsonResponse({ type: "MODEL", location: "US" });
        }
        return jsonResponse({
          type: "TABLE",
          location: "US",
          numRows: "1234",
          schema: {
            fields: [
              { name: "region", type: "STRING" },
              { name: "tags", type: "STRING", mode: "REPEATED" },
              { name: "revenue", type: "INTEGER" },
            ],
          },
        });
      },
    });

    const meta = await bq.getTable("ya29.tok", { projectId: "my-proj", datasetId: "sales", tableId: "orders" });
    expect(meta.location).toBe("US");
    expect(meta.rowCount).toBe(1234);
    expect(meta.fields.map((f) => [f.id, f.nativeType])).toEqual([
      ["region", "STRING"],
      ["revenue", "INT64"],
    ]);
    expect(meta.skipped).toEqual([{ name: "tags", type: "ARRAY<STRING>" }]);
    expect(calls[0]).toContain("/projects/my-proj/datasets/sales/tables/orders");

    await expect(
      bq.getTable("ya29.tok", { projectId: "my-proj", datasetId: "sales", tableId: "my_model" }),
    ).rejects.toMatchObject({ kind: "unsupported_table_type" });
  });

  it("listTableData caps maxResults at 20 and omits skipped columns", async () => {
    let seenUrl = "";
    const bq = createBigQueryApi({
      fetch: async (url) => {
        seenUrl = url;
        return jsonResponse({
          rows: [
            { f: [{ v: "APAC" }, { v: [{ v: "x" }] }, { v: "true" }] },
            { f: [{ v: "EMEA" }, { v: [] }, { v: "false" }] },
          ],
        });
      },
    });
    const schema: BigQuerySchemaField[] = [
      { name: "region", type: "STRING" },
      { name: "tags", type: "STRING", mode: "REPEATED" },
      { name: "active", type: "BOOL" },
    ];
    const preview = await bq.listTableData("ya29.tok", { projectId: "p", datasetId: "d", tableId: "t" }, schema, 100);
    expect(seenUrl).toContain("/tables/t/data?maxResults=20");
    expect(preview).toEqual({
      columns: ["region", "active"],
      rows: [
        ["APAC", true],
        ["EMEA", false],
      ],
    });
  });

  it("startQuery completes immediately with pagination up to maxResults and passes maximumBytesBilled", async () => {
    const requests: { url: string; body?: unknown }[] = [];
    const bq = createBigQueryApi({
      fetch: async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, body });
        if (init?.method === "POST") {
          return jsonResponse({
            jobComplete: true,
            jobReference: { projectId: "bill-proj", jobId: "job-1", location: "US" },
            totalBytesProcessed: "4096",
            schema: { fields: [{ name: "d0", type: "STRING" }, { name: "m0", type: "INT64" }] },
            rows: [
              { f: [{ v: "APAC" }, { v: "10" }] },
              { f: [{ v: "EMEA" }, { v: "20" }] },
            ],
            pageToken: "page-2",
          });
        }
        return jsonResponse({
          jobComplete: true,
          schema: { fields: [{ name: "d0", type: "STRING" }, { name: "m0", type: "INT64" }] },
          rows: [
            { f: [{ v: "AMER" }, { v: "30" }] },
            { f: [{ v: "LATAM" }, { v: "40" }] },
          ],
        });
      },
    });

    const res = await bq.startQuery("ya29.tok", "bill-proj", {
      sql: "SELECT region AS d0, SUM(rev) AS m0 FROM `p.d.t` GROUP BY 1",
      location: "US",
      maxBytesBilled: 10_000_000,
      maxResults: 3,
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]!.body).toMatchObject({
      useLegacySql: false,
      jobCreationMode: "JOB_CREATION_OPTIONAL",
      location: "US",
      maximumBytesBilled: "10000000",
      maxResults: 3,
    });
    expect(requests[1]!.url).toContain("/projects/bill-proj/queries/job-1?");
    expect(requests[1]!.url).toContain("pageToken=page-2");
    expect(requests[1]!.url).toContain("maxResults=1");
    expect(res).toEqual({
      status: "ready",
      result: {
        columns: ["d0", "m0"],
        rows: [
          ["APAC", 10],
          ["EMEA", 20],
          ["AMER", 30],
        ],
        truncated: true,
      },
      bytesProcessed: 4096,
      location: "US",
    });
  });

  it("startQuery returns pending immediately when jobComplete is false without polling, then pollQueryJob and cancelQueryJob work", async () => {
    let calls = 0;
    let pollComplete = false;
    let cancelledUrl = "";
    const bq = createBigQueryApi({
      fetch: async (url, init) => {
        calls++;
        if (url.endsWith("/queries") && init?.method === "POST") {
          return jsonResponse({
            jobComplete: false,
            jobReference: { projectId: "bill-proj", jobId: "slow-job", location: "EU" },
          });
        }
        if (url.includes("/jobs/slow-job/cancel") && init?.method === "POST") {
          cancelledUrl = url;
          return jsonResponse({});
        }
        if (!pollComplete) {
          return jsonResponse({ jobComplete: false });
        }
        return jsonResponse({
          jobComplete: true,
          totalBytesProcessed: "2048",
          schema: { fields: [{ name: "n", type: "INT64" }] },
          rows: [{ f: [{ v: "99" }] }],
        });
      },
    });

    const started = await bq.startQuery("ya29.tok", "bill-proj", { sql: "SELECT 99 AS n", maxBytesBilled: null });
    expect(started).toEqual({ status: "pending", jobId: "slow-job", location: "EU" });
    expect(calls).toBe(1);

    expect(await bq.pollQueryJob("ya29.tok", "bill-proj", "slow-job", "EU")).toEqual({ status: "pending" });
    pollComplete = true;
    expect(await bq.pollQueryJob("ya29.tok", "bill-proj", "slow-job", "EU")).toEqual({
      status: "ready",
      result: { columns: ["n"], rows: [[99]] },
      bytesProcessed: 2048,
    });

    await bq.cancelQueryJob("ya29.tok", "bill-proj", "slow-job", "EU");
    expect(cancelledUrl).toContain("/projects/bill-proj/jobs/slow-job/cancel?location=EU");
  });

  it("maps 401 to GoogleError('unauthorized') and BigQuery HTTP/reason errors to BigQueryError kinds", async () => {
    const respond = (status: number, body: unknown, headers?: Record<string, string>) =>
      createBigQueryApi({ fetch: async () => jsonResponse(body, status, headers) });

    // 401 -> GoogleError("unauthorized") so TokenMinter invalidates cache & retries once!
    await expect(
      respond(401, { error: { message: "Invalid Credentials" } }).startQuery("ya29.bad", "p", { sql: "SELECT 1" }),
    ).rejects.toBeInstanceOf(GoogleError);

    const bytesError = await respond(400, {
      error: { message: "Query exceeded limit for bytes billed", errors: [{ reason: "bytesBilledLimitExceeded" }] },
    })
      .startQuery("ya29.ok", "p", { sql: "SELECT 1" })
      .catch((err: unknown) => err);
    expect(bytesError).toBeInstanceOf(BigQueryError);
    expect(bytesError).toMatchObject({ kind: "bytes_limit" });

    await expect(
      respond(403, { error: { message: "Access Denied", errors: [{ reason: "accessDenied" }] } }).getTable("ya29.ok", {
        projectId: "p",
        datasetId: "d",
        tableId: "t",
      }),
    ).rejects.toMatchObject({ kind: "no_access", status: 403 });

    await expect(
      respond(404, { error: { message: "Not found", errors: [{ reason: "notFound" }] } }).getTable("ya29.ok", {
        projectId: "p",
        datasetId: "d",
        tableId: "t",
      }),
    ).rejects.toMatchObject({ kind: "not_found", status: 404 });
    await expect(
      respond(404, { error: { message: "Not found", errors: [{ reason: "notFound" }] } }).pollQueryJob("ya29.ok", "p", "j1"),
    ).rejects.toMatchObject({ kind: "job_not_found", status: 404 });

    await expect(
      respond(429, { error: { message: "Rate limit", errors: [{ reason: "rateLimitExceeded" }] } }, { "retry-after": "15" }).startQuery(
        "ya29.ok",
        "p",
        { sql: "SELECT 1" },
      ),
    ).rejects.toMatchObject({ kind: "rate_limited", retryAfterSeconds: 15 });

    await expect(
      respond(403, { error: { message: "Quota exceeded", errors: [{ reason: "quotaExceeded" }] } }).startQuery("ya29.ok", "p", {
        sql: "SELECT 1",
      }),
    ).rejects.toMatchObject({ kind: "quota_exceeded" });

    // 403s that aren't about reading the table never come back as no_access (which marks the binding broken).
    const startWith403 = (reason?: string) =>
      respond(403, { error: { message: "Forbidden", ...(reason && { errors: [{ reason }] }) } }).startQuery("ya29.ok", "p", { sql: "SELECT 1" });
    await expect(startWith403("billingNotEnabled")).rejects.toMatchObject({ kind: "billing", status: 403 });
    await expect(startWith403("responseTooLarge")).rejects.toMatchObject({ kind: "too_large", status: 403 });
    await expect(startWith403()).rejects.toMatchObject({ kind: "error", status: 403 });
    await expect(startWith403("accessDenied")).rejects.toMatchObject({ kind: "no_access", status: 403 });
  });

  it("treats `errors` on a finished job with a result as warnings, and only fails a finished job without one", async () => {
    const respond = (body: unknown) => createBigQueryApi({ fetch: async () => jsonResponse(body, 200) });
    const warned = await respond({
      jobComplete: true,
      jobReference: { projectId: "p", jobId: "j1" },
      schema: { fields: [{ name: "n", type: "INT64" }] },
      rows: [{ f: [{ v: "1" }] }],
      errors: [{ reason: "stopped", message: "A warning, not a failure" }],
    }).startQuery("ya29.ok", "p", { sql: "SELECT 1 AS n" });
    expect(warned).toMatchObject({ status: "ready", result: { columns: ["n"], rows: [[1]] } });

    const stillRunning = await respond({
      jobComplete: false,
      jobReference: { projectId: "p", jobId: "j2" },
      errors: [{ reason: "backendError", message: "retrying" }],
    }).pollQueryJob("ya29.ok", "p", "j2");
    expect(stillRunning).toEqual({ status: "pending" });

    await expect(
      respond({ jobComplete: true, jobReference: { projectId: "p", jobId: "j3" }, errors: [{ reason: "invalidQuery", message: "Bad SQL" }] })
        .pollQueryJob("ya29.ok", "p", "j3"),
    ).rejects.toMatchObject({ kind: "invalid_query", message: "Bad SQL" });
  });
});
