#!/usr/bin/env bun
/**
 * Test only: the real server with fake Google, BigQuery and OIDC issuer behind it, for the e2e specs. Production never
 * reaches this file. Specs drive the fakes through a control server on `--control-port` (127.0.0.1 only). Holds and
 * counts are scoped to a file or account, so specs running side by side never hold each other's calls.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createAesGcmCipher } from "../google/credentials";
import type { GoogleApi, GoogleErrorKind } from "../google/google";
import { createAccessTokenCache } from "../google/tokenCache";
import { createLogger } from "../log";
import { folderAssets } from "../routes/assets";
import { resolveSettings } from "../settings";
import { readThrough } from "../sources/links";
import { startServer } from "../start";
import { createFakeBigQuery } from "./fakeBigQuery";
import { createFakeGoogle } from "./fakeGoogle";
import { createFakeIssuer } from "./fakeIssuer";

export const E2E_GOOGLE_CLIENT_ID = "123456789012-e2eserver.apps.googleusercontent.com";
export const E2E_OIDC_CLIENT_ID = "querycast-e2e-google";

const args = Bun.argv.slice(2);
function take(flag: string): string {
  const at = args.indexOf(flag);
  if (at === -1 || !args[at + 1]) throw new Error(`e2eMain needs ${flag}`);
  const [, value] = args.splice(at, 2);
  return value!;
}
const controlPort = Number(take("--control-port"));
const issuerPort = Number(take("--issuer-port"));

const issuer = await createFakeIssuer({ url: `http://127.0.0.1:${issuerPort}`, clientId: E2E_OIDC_CLIENT_ID });
await issuer.listen(issuerPort);
const google = createFakeGoogle({ clientId: E2E_GOOGLE_CLIENT_ID });
const bigquery = createFakeBigQuery({ scopesOfAccessToken: (token) => google.scopesOfAccessToken(token) });

const resolved = resolveSettings(
  [
    ...args,
    ...["--host", "127.0.0.1", "--auth", "accounts", "--base-url", `http://127.0.0.1:${args[args.indexOf("--port") + 1]}`],
    ...["--oidc-issuer", issuer.url, "--oidc-client-id", issuer.clientId, "--password-sign-in", "false"],
    ...["--allowed-domains", "example.com", "--google-client-id", google.clientId, "--google-api-key", "fake-e2e-picker-key"],
    ...["--log-level", "warn"],
  ],
  {},
);
if (!resolved.ok) throw new Error(resolved.errors.join("\n"));
const log = createLogger(resolved.settings.logLevel);
const dist = join(import.meta.dir, "..", "..", "dist");
if (!existsSync(join(dist, "index.html"))) throw new Error("Build the app first (bun run build): the e2e Google server serves dist/");

/** `started` resolves once a call is waiting on `gate`. */
type Hold = { gate: Promise<void>; open: () => void; started: Promise<void>; arrived: () => void };
const holds = new Map<string, Hold>();
const holdKey = (what: string, scope: string) => `${what}:${scope}`;
function hold(): Hold {
  let open!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const started = new Promise<void>((resolve) => (arrived = resolve));
  return { gate, open, started, arrived };
}
async function passHold(what: string, scope: string): Promise<void> {
  const held = holds.get(holdKey(what, scope));
  if (!held) return;
  held.arrived();
  await held.gate;
}
const subOf = (refreshToken: string) => refreshToken.replace(/^1\/\/fake-refresh-/, "");

const api: GoogleApi = {
  ...google.api,
  async fetchValues(accessToken, fileId, range, options) {
    await passHold("fetch", fileId);
    return google.api.fetchValues(accessToken, fileId, range, options);
  },
  async refreshAccessToken(refreshToken, scope) {
    await passHold("token", subOf(refreshToken));
    return google.api.refreshAccessToken(refreshToken, scope);
  },
  async revoke(token) {
    await passHold("revoke", subOf(token));
    return google.api.revoke(token);
  },
};

const publicSheets = new Map<string, string>();
const publicReads: string[] = [];
async function sheetFetch(url: string): Promise<Response> {
  const fileId = /\/d\/(?:e\/)?([\w-]+)\//.exec(new URL(url).pathname)?.[1] ?? "";
  const csv = publicSheets.get(fileId);
  if (csv === undefined) return new Response(null, { status: 302, headers: { location: "https://accounts.google.com/ServiceLogin" } });
  publicReads.push(fileId);
  return new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8" } });
}

const tokenCache = createAccessTokenCache();
const running = await startServer(resolved.settings, log, folderAssets(dist), {
  sheetFetch,
  googleConnect: { api, cipher: createAesGcmCipher(new Uint8Array(randomBytes(32))), tokenCache, bigqueryApi: bigquery.api },
});
const db = running.db;

const TIME_COLUMNS = ["last_checked_at", "refresh_requested_at", "last_failure_at", "backoff_until"] as const;

/** Ages the rows instead of moving the clock, since browser clocks stay real. */
async function ageBindings(seconds: number, reportId?: string): Promise<number> {
  let query = db.selectFrom("sheet_bindings").select(["id", ...TIME_COLUMNS]);
  if (reportId) query = query.where("report_id", "in", await readThrough(db, reportId));
  const rows = await query.execute();
  const older = (value: string | null) => (value ? new Date(Date.parse(value) - seconds * 1000).toISOString() : null);
  for (const row of rows) {
    await db
      .updateTable("sheet_bindings")
      .set(Object.fromEntries(TIME_COLUMNS.map((column) => [column, older(row[column])])))
      .where("id", "=", row.id)
      .execute();
  }
  return rows.length;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function control(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  const body = (request.method === "POST" ? await request.json().catch(() => ({})) : {}) as Record<string, unknown>;
  switch (path) {
    case "/google/code": {
      const email = String(body.email);
      const code = google.issueCode({
        sub: typeof body.sub === "string" ? body.sub : `g-${email}`,
        email,
        ...(typeof body.scope === "string" && body.scope && { scope: body.scope }),
        ...(body.refreshToken === false && { refreshToken: false }),
      });
      return json({ code });
    }
    case "/google/sheet":
      google.setSheet(String(body.fileId), Number(body.sheetId), body.values as string[][]);
      return json({ ok: true });
    case "/google/public-sheet":
      if (typeof body.csv === "string") publicSheets.set(String(body.fileId), body.csv);
      else publicSheets.delete(String(body.fileId));
      return json({ reads: publicReads.filter((id) => id === body.fileId).length });
    case "/google/delete-sheet":
      google.deleteSheet(String(body.fileId), Number(body.sheetId));
      return json({ ok: true });
    case "/google/expire":
      google.expire(google.refreshTokenFor(String(body.sub)));
      tokenCache.clear();
      return json({ ok: true });
    case "/google/fail":
      google.failNext(body.kind as GoogleErrorKind, typeof body.retryAfterSeconds === "number" ? body.retryAfterSeconds : undefined);
      return json({ ok: true });
    case "/google/hold": {
      const key = holdKey(String(body.what), String(body.scope));
      if (holds.has(key)) return json({ error: `${key} is already held` }, 400);
      holds.set(key, hold());
      return json({ ok: true });
    }
    case "/google/started": {
      const held = holds.get(holdKey(String(body.what), String(body.scope)));
      if (!held) return json({ error: "nothing held" }, 400);
      // oxlint-disable-next-line querycast/no-sleep-in-tests -- the fake server's own deadline, so a held call that never arrives answers 408 instead of hanging the spec
      const waited = await Promise.race([held.started.then(() => true), Bun.sleep(30_000).then(() => false)]);
      return waited ? json({ ok: true }) : json({ error: "no call arrived" }, 408);
    }
    case "/google/release": {
      const key = holdKey(String(body.what), String(body.scope));
      holds.get(key)?.open();
      holds.delete(key);
      return json({ ok: true });
    }
    case "/google/calls":
      return json({ fetches: google.fetches.filter((f) => f.fileId === body.fileId).length });
    case "/bindings/age":
      return json({ aged: await ageBindings(Number(body.seconds), typeof body.reportId === "string" ? body.reportId : undefined) });
    case "/bigquery/table":
      bigquery.setTable(body as unknown as Parameters<typeof bigquery.setTable>[0]);
      return json({ ok: true });
    case "/bigquery/calls": {
      const project = String(body.projectId);
      return json({
        queries: bigquery.queries
          .filter((q) => q.sql.includes(`\`${project}.`))
          .map((q) => ({ sql: q.sql, billingProjectId: q.billingProjectId, maxBytesBilled: q.maxBytesBilled })),
        previews: bigquery.previews.filter((p) => p.ref.projectId === project).length,
        tableGets: bigquery.tableGets.filter((t) => t.ref.projectId === project).length,
      });
    }
    default:
      return json({ error: "not found" }, 404);
  }
}

Bun.serve({ hostname: "127.0.0.1", port: controlPort, fetch: control });
log.warn(`e2e Google server on ${running.url} (controls on 127.0.0.1:${controlPort}, issuer ${issuer.url})`);

const shutdown = () => void Promise.all([running.stop(), issuer.close()]).finally(() => process.exit(0));
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
