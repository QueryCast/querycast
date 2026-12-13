import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Database } from "../db";
import { silentLogger } from "../log";
import { createFakeGoogle } from "../test/fakeGoogle";
import { createAesGcmCipher, createCredentials, CredentialUnavailable } from "./credentials";
import { BIGQUERY_READONLY_SCOPE, DRIVE_FILE_SCOPE, GoogleError } from "./google";
import { ACCESS_TOKEN_EXPIRY_BUFFER_MS, createAccessTokenCache, createTokenMinter } from "./tokenCache";

const open: Database[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((d) => d.close()));
});

async function setup() {
  let nowMs = Date.parse("2026-12-06T12:00:00.000Z");
  const now = () => new Date(nowMs);
  const advanceMs = (ms: number) => {
    nowMs += ms;
  };
  const database = await openDatabase({ kind: "sqlite", path: ":memory:" });
  open.push(database);
  const cache = createAccessTokenCache(now);
  const credentials = createCredentials(database.db, createAesGcmCipher(randomBytes(32)), now, (owner) => cache.invalidate(owner));
  const google = createFakeGoogle();
  const minter = createTokenMinter({ credentials, api: google.api, cache, log: silentLogger });
  return { database, cache, credentials, google, minter, now, advanceMs };
}

describe("AccessTokenCache", () => {
  it("returns cached tokens while strictly more than 60s remain and refreshes at or below 60s", async () => {
    let nowMs = 1_000_000;
    const cache = createAccessTokenCache(() => new Date(nowMs));
    let calls = 0;
    const mint = async () => ({ accessToken: `ya29.tok-${++calls}`, expiresIn: 300 });

    const first = await cache.getOrMint("u1", 1, mint);
    expect(first).toEqual({ accessToken: "ya29.tok-1", expiresIn: 300 });
    expect(calls).toBe(1);

    // 239s elapsed -> 61s remain (> 60s buffer): cache hit.
    nowMs += 239_000;
    const hit = await cache.getOrMint("u1", 1, mint);
    expect(hit).toEqual({ accessToken: "ya29.tok-1", expiresIn: 61 });
    expect(calls).toBe(1);

    // 1s later -> exactly 60s remain (not > 60s): cache miss, refreshes.
    nowMs += 1_000;
    expect(300_000 - 240_000).toBe(ACCESS_TOKEN_EXPIRY_BUFFER_MS);
    const refreshed = await cache.getOrMint("u1", 1, mint);
    expect(refreshed).toEqual({ accessToken: "ya29.tok-2", expiresIn: 300 });
    expect(calls).toBe(2);
  });

  it("coalesces concurrent refreshes for the same (owner, revision) into one mint call", async () => {
    const cache = createAccessTokenCache(() => new Date(1_000_000));
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const mint = async () => {
      calls += 1;
      await gate;
      return { accessToken: `ya29.shared-${calls}`, expiresIn: 3600 };
    };

    const requests = Array.from({ length: 8 }, () => cache.getOrMint("u1", 1, mint));
    release();
    const results = await Promise.all(requests);
    expect(calls).toBe(1);
    expect(new Set(results.map((r) => r.accessToken))).toEqual(new Set(["ya29.shared-1"]));
  });

  it("isolates entries by (owner, revision) so a new revision or different owner never reuses another's token", async () => {
    const cache = createAccessTokenCache(() => new Date(1_000_000));
    let calls = 0;
    const mint = async () => ({ accessToken: `ya29.tok-${++calls}`, expiresIn: 3600 });

    expect((await cache.getOrMint("u1", 1, mint)).accessToken).toBe("ya29.tok-1");
    expect((await cache.getOrMint("u2", 1, mint)).accessToken).toBe("ya29.tok-2");
    expect((await cache.getOrMint("u1", 2, mint)).accessToken).toBe("ya29.tok-3");
    expect((await cache.getOrMint("u1", 2, mint)).accessToken).toBe("ya29.tok-3");
    expect(calls).toBe(3);
  });

  it("removes in-flight state on error and never caches failures", async () => {
    const cache = createAccessTokenCache(() => new Date(1_000_000));
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const failing = async () => {
      calls += 1;
      await gate;
      throw new Error("boom");
    };

    const p1 = cache.getOrMint("u1", 1, failing);
    const p2 = cache.getOrMint("u1", 1, failing);
    const settled = Promise.allSettled([p1, p2]);
    release();
    const [r1, r2] = await settled;
    expect(r1.status).toBe("rejected");
    expect(r2.status).toBe("rejected");
    expect((r1 as PromiseRejectedResult).reason).toMatchObject({ message: "boom" });
    expect((r2 as PromiseRejectedResult).reason).toMatchObject({ message: "boom" });
    expect(calls).toBe(1);

    const recovered = await cache.getOrMint("u1", 1, async () => ({ accessToken: "ya29.ok", expiresIn: 3600 }));
    expect(recovered.accessToken).toBe("ya29.ok");
  });

  it("prevents an in-flight mint started before invalidate() from repopulating the cache", async () => {
    const cache = createAccessTokenCache(() => new Date(1_000_000));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    const stale = cache.getOrMint("u1", 1, async () => {
      await gate;
      return { accessToken: "ya29.stale", expiresIn: 3600 };
    });
    cache.invalidate("u1");
    release();
    expect((await stale).accessToken).toBe("ya29.stale");

    const fresh = await cache.getOrMint("u1", 1, async () => ({ accessToken: "ya29.fresh", expiresIn: 3600 }));
    expect(fresh.accessToken).toBe("ya29.fresh");
  });

  it("caches narrowed scopes independently at the same revision and evicts only older revisions", async () => {
    const cache = createAccessTokenCache(() => new Date(1_000_000));
    let calls = 0;
    const mint = (label: string) => async () => ({ accessToken: `ya29.${label}-${++calls}`, expiresIn: 3600 });

    const drive1 = await cache.getOrMint("u1", 1, mint("drive"), DRIVE_FILE_SCOPE);
    const bq1 = await cache.getOrMint("u1", 1, mint("bq"), BIGQUERY_READONLY_SCOPE);
    expect(drive1.accessToken).toBe("ya29.drive-1");
    expect(bq1.accessToken).toBe("ya29.bq-2");

    expect((await cache.getOrMint("u1", 1, mint("drive"), DRIVE_FILE_SCOPE)).accessToken).toBe("ya29.drive-1");
    expect((await cache.getOrMint("u1", 1, mint("bq"), BIGQUERY_READONLY_SCOPE)).accessToken).toBe("ya29.bq-2");
    expect(calls).toBe(2);

    // Caching revision 2 evicts revision 1 entries.
    const drive2 = await cache.getOrMint("u1", 2, mint("drive2"), DRIVE_FILE_SCOPE);
    expect(drive2.accessToken).toBe("ya29.drive2-3");
    expect((await cache.getOrMint("u1", 1, mint("drive1-again"), DRIVE_FILE_SCOPE)).accessToken).toBe("ya29.drive1-again-4");
  });
});

describe("createTokenMinter", () => {
  it("enforces requiredScope before touching cache or Google, and shares cached tokens across calls", async () => {
    const { credentials, google, minter, advanceMs } = await setup();
    const code = google.issueCode({ sub: "g-1", email: "ada@example.com" });
    const exchanged = await google.api.exchangeCode(code, "postmessage");
    await credentials.store("u1", {
      googleSub: "g-1",
      email: "ada@example.com",
      refreshToken: exchanged.refreshToken!,
      scopes: ["openid", DRIVE_FILE_SCOPE],
    });

    const err = await minter.mintAccessToken("u1", BIGQUERY_READONLY_SCOPE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CredentialUnavailable);
    expect((err as CredentialUnavailable).reason).toBe("missing_scope");
    expect((err as CredentialUnavailable).missingScope).toBe(BIGQUERY_READONLY_SCOPE);
    expect(google.refreshedWith).toEqual([]);

    const held = google.holdTokenRefreshes();
    const batch = Array.from({ length: 8 }, () => minter.mintAccessToken("u1", DRIVE_FILE_SCOPE));
    await held.started;
    held.release();
    const tokens = await Promise.all(batch);
    expect(google.refreshedWith).toHaveLength(1);
    expect(new Set(tokens.map((t) => t.accessToken)).size).toBe(1);

    // Still fails BigQuery scope even though an access token is cached for (u1, rev 1).
    await expect(minter.mintAccessToken("u1", BIGQUERY_READONLY_SCOPE)).rejects.toMatchObject({ reason: "missing_scope" });

    // Expanding scopes via upgradeSameAccount bumps revision and invalidates the old cached token.
    await credentials.upgradeSameAccount("u1", "g-1", { scopes: [BIGQUERY_READONLY_SCOPE] });
    const bqToken = await minter.mintAccessToken("u1", BIGQUERY_READONLY_SCOPE);
    expect(bqToken.accessToken).not.toBe(tokens[0]!.accessToken);
    expect(google.refreshedWith).toHaveLength(2);

    advanceMs(60_000);
    expect((await minter.mintAccessToken("u1", BIGQUERY_READONLY_SCOPE)).accessToken).toBe(bqToken.accessToken);
    expect(google.refreshedWith).toHaveLength(2);

    advanceMs(3500_000);
    const renewed = await minter.mintAccessToken("u1", BIGQUERY_READONLY_SCOPE);
    expect(renewed.accessToken).not.toBe(bqToken.accessToken);
    expect(google.refreshedWith).toHaveLength(3);
  });

  it("marks credential broken and invalidates cache on invalid_grant, remove, and markBroken", async () => {
    const { credentials, google, minter, advanceMs } = await setup();
    const code = google.issueCode({ sub: "g-1", email: "ada@example.com" });
    const exchanged = await google.api.exchangeCode(code, "postmessage");
    await credentials.store("u1", {
      googleSub: "g-1",
      email: "ada@example.com",
      refreshToken: exchanged.refreshToken!,
      scopes: ["openid", DRIVE_FILE_SCOPE],
    });

    const t1 = await minter.mintAccessToken("u1", DRIVE_FILE_SCOPE);
    expect(google.refreshedWith).toHaveLength(1);

    // Expiring + advancing past cache triggers invalid_grant -> marks broken.
    google.expire(google.refreshTokenFor("g-1"));
    advanceMs(3600_000);
    await expect(minter.mintAccessToken("u1", DRIVE_FILE_SCOPE)).rejects.toMatchObject({ reason: "broken", detail: "invalid_grant" });
    expect((await credentials.get("u1"))?.status).toBe("broken");

    // Re-storing a fresh credential invalidates any prior cache entry and mints a new token.
    const code2 = google.issueCode({ sub: "g-1", email: "ada@example.com" });
    const exchanged2 = await google.api.exchangeCode(code2, "postmessage");
    await credentials.store("u1", {
      googleSub: "g-1",
      email: "ada@example.com",
      refreshToken: exchanged2.refreshToken!,
      scopes: ["openid", DRIVE_FILE_SCOPE],
    });
    const t2 = await minter.mintAccessToken("u1", DRIVE_FILE_SCOPE);
    expect(t2.accessToken).not.toBe(t1.accessToken);

    await credentials.remove("u1");
    await expect(minter.mintAccessToken("u1", DRIVE_FILE_SCOPE)).rejects.toMatchObject({ reason: "not_connected" });
  });

  it("withAccessToken invalidates and retries once on 401 unauthorized, surfacing revocation immediately while cached", async () => {
    const { credentials, google, minter } = await setup();
    const code = google.issueCode({ sub: "g-1", email: "ada@example.com" });
    const exchanged = await google.api.exchangeCode(code, "postmessage");
    await credentials.store("u1", {
      googleSub: "g-1",
      email: "ada@example.com",
      refreshToken: exchanged.refreshToken!,
      scopes: ["openid", DRIVE_FILE_SCOPE],
    });

    const cached = await minter.mintAccessToken("u1", { requiredScope: DRIVE_FILE_SCOPE, scope: DRIVE_FILE_SCOPE });
    expect(google.refreshedWith).toHaveLength(1);

    // A transient 401 on a cached token: invalidate, mint, retry once.
    const seenTokens: string[] = [];
    const recovered = await minter.withAccessToken(
      "u1",
      async (token) => {
        seenTokens.push(token.accessToken);
        if (seenTokens.length === 1) throw new GoogleError("unauthorized");
        return "ok";
      },
      { requiredScope: DRIVE_FILE_SCOPE, scope: DRIVE_FILE_SCOPE },
    );
    expect(recovered).toBe("ok");
    expect(seenTokens).toHaveLength(2);
    expect(seenTokens[0]).toBe(cached.accessToken);
    expect(seenTokens[1]).not.toBe(cached.accessToken);
    expect(google.refreshedWith).toHaveLength(2);

    // A 403 neither invalidates nor retries.
    await expect(
      minter.withAccessToken(
        "u1",
        async () => {
          throw new GoogleError("no_access");
        },
        { requiredScope: DRIVE_FILE_SCOPE, scope: DRIVE_FILE_SCOPE },
      ),
    ).rejects.toMatchObject({ kind: "no_access" });
    expect(google.refreshedWith).toHaveLength(2);

    // Revoked while the cached token is unexpired: the re-mint fails with invalid_grant and marks the credential broken.
    google.expire(google.refreshTokenFor("g-1"));
    await expect(
      minter.withAccessToken(
        "u1",
        async (token) => google.api.fetchValues(token.accessToken, "1File", { sheetId: 0 }),
        { requiredScope: DRIVE_FILE_SCOPE, scope: DRIVE_FILE_SCOPE },
      ),
    ).rejects.toMatchObject({ reason: "broken", detail: "invalid_grant" });
    expect((await credentials.get("u1"))?.status).toBe("broken");
  });

  it("does not cache under a stale revision key when a concurrent store bumps revision mid-mint", async () => {
    const { credentials, google, cache } = await setup();
    const code1 = google.issueCode({ sub: "g-1", email: "ada@example.com" });
    const ex1 = await google.api.exchangeCode(code1, "postmessage");
    await credentials.store("u1", {
      googleSub: "g-1",
      email: "ada@example.com",
      refreshToken: ex1.refreshToken!,
      scopes: ["openid", DRIVE_FILE_SCOPE],
    });

    // Simulate store() running between credentials.get() (reads rev 1) and withRefreshToken() (reads rev 2).
    const baseGet = credentials.get.bind(credentials);
    let raced = false;
    const racingCredentials = {
      ...credentials,
      async get(owner: string) {
        const info = await baseGet(owner);
        if (!raced && info) {
          raced = true;
          const code2 = google.issueCode({ sub: "g-1", email: "ada@example.com" });
          const ex2 = await google.api.exchangeCode(code2, "postmessage");
          await credentials.store(owner, {
            googleSub: "g-1",
            email: "ada@example.com",
            refreshToken: ex2.refreshToken!,
            scopes: ["openid", DRIVE_FILE_SCOPE],
          });
        }
        return info;
      },
    };

    const minter = createTokenMinter({ credentials: racingCredentials, api: google.api, cache, log: silentLogger });
    const first = await minter.mintAccessTokenWithRevision("u1", { requiredScope: DRIVE_FILE_SCOPE, scope: DRIVE_FILE_SCOPE });
    expect(first.revision).toBe(2);

    // Nothing was cached under stale revision 1 (so a subsequent call at rev 2 mints and caches cleanly under rev 2).
    const rev1Probe = await cache.getOrMint("u1", 1, async () => ({ accessToken: "probe-rev1", expiresIn: 3600 }), DRIVE_FILE_SCOPE);
    expect(rev1Probe.accessToken).toBe("probe-rev1");
  });
});
