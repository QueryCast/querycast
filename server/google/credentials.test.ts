import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Database } from "../db";
import { createAesGcmCipher, createCredentials, credentialAad, loadCredentialsKey, parseCredentialsKey } from "./credentials";
import { BIGQUERY_READONLY_SCOPE, DRIVE_FILE_SCOPE } from "./google";

const KEY = randomBytes(32);

describe("the AES-256-GCM cipher", () => {
  it("decrypts what it encrypted with the same associated data", () => {
    const cipher = createAesGcmCipher(KEY);
    const aad = credentialAad("user-1", "google-sub-1");
    const sealed = cipher.encrypt("1//refresh-token", aad);
    expect(sealed).not.toContain("refresh-token");
    expect(cipher.decrypt(sealed, aad)).toBe("1//refresh-token");
  });

  it("never produces the same ciphertext twice", () => {
    const cipher = createAesGcmCipher(KEY);
    const aad = credentialAad("user-1", "sub");
    expect(cipher.encrypt("token", aad)).not.toBe(cipher.encrypt("token", aad));
  });

  it("refuses a ciphertext moved to another user or Google account", () => {
    const cipher = createAesGcmCipher(KEY);
    const sealed = cipher.encrypt("token", credentialAad("user-1", "sub-1"));
    expect(() => cipher.decrypt(sealed, credentialAad("user-2", "sub-1"))).toThrow();
    expect(() => cipher.decrypt(sealed, credentialAad("user-1", "sub-2"))).toThrow();
  });

  it("refuses a ciphertext sealed with another key", () => {
    const aad = credentialAad("user-1", "sub-1");
    const sealed = createAesGcmCipher(KEY).encrypt("token", aad);
    expect(() => createAesGcmCipher(randomBytes(32)).decrypt(sealed, aad)).toThrow();
  });

  it("refuses a tampered ciphertext", () => {
    const cipher = createAesGcmCipher(KEY);
    const aad = credentialAad("user-1", "sub-1");
    const sealed = cipher.encrypt("token", aad);
    const last = sealed.at(-2) === "A" ? "B" : "A";
    expect(() => cipher.decrypt(`${sealed.slice(0, -2)}${last}${sealed.at(-1)}`, aad)).toThrow();
  });

  it("does not confuse associated data that only differs in where the parts split", () => {
    expect(credentialAad("ab", "c")).not.toBe(credentialAad("a", "bc"));
  });
});

describe("the credentials key", () => {
  it("reads 32 bytes written as base64 or hex", () => {
    expect(parseCredentialsKey(KEY.toString("base64"))).toEqual(new Uint8Array(KEY));
    expect(parseCredentialsKey(KEY.toString("hex"))).toEqual(new Uint8Array(KEY));
    expect(parseCredentialsKey(`  ${KEY.toString("base64")}\n`)).toEqual(new Uint8Array(KEY));
  });

  it("refuses a key that is not 32 bytes", () => {
    expect(() => parseCredentialsKey("too-short")).toThrow(/32 bytes/);
    expect(() => parseCredentialsKey(randomBytes(16).toString("base64"))).toThrow(/32 bytes/);
  });

  it("is absent when neither the variable nor a key file is set", () => {
    expect(loadCredentialsKey({ credentialsKey: null, dataDir: "/srv/data" })).toBeNull();
  });

  it("reads a key file given by path", () => {
    const files: Record<string, string> = { "/etc/querycast/key": `${KEY.toString("base64")}\n` };
    const key = loadCredentialsKey({ credentialsKey: "/etc/querycast/key", dataDir: "/srv/data" }, (path) => files[path]!);
    expect(key).toEqual(new Uint8Array(KEY));
  });

  it("refuses a key file inside the data dir, which backups copy", () => {
    expect(() => loadCredentialsKey({ credentialsKey: "/srv/data/key", dataDir: "/srv/data" }, () => KEY.toString("base64"))).toThrow(
      /outside the data dir/,
    );
    expect(() => loadCredentialsKey({ credentialsKey: "./data/sub/key", dataDir: "data" }, () => KEY.toString("base64"))).toThrow(/outside the data dir/);
  });
});

const openDbs: Database[] = [];
afterEach(async () => {
  await Promise.all(openDbs.splice(0).map((d) => d.close()));
});

describe("credential scopes and same-account upgrades", () => {
  it("persists canonical sorted scopes on credentials and pending replacements", async () => {
    const database = await openDatabase({ kind: "sqlite", path: ":memory:" });
    openDbs.push(database);
    const invalidated: string[] = [];
    const creds = createCredentials(database.db, createAesGcmCipher(KEY), () => new Date("2026-12-06T00:00:00Z"), (o) => invalidated.push(o));

    const stored = await creds.store("u1", {
      googleSub: "g-1",
      email: "ada@example.com",
      refreshToken: "1//tok-1",
      scopes: ["openid", DRIVE_FILE_SCOPE],
    });
    expect(stored.scopes).toEqual([DRIVE_FILE_SCOPE, "openid"]);
    expect(stored.revision).toBe(1);
    expect(invalidated).toEqual(["u1"]);

    // Same-account reconnect with unchanged scopes preserves revision and does not invalidate.
    const same = await creds.upgradeSameAccount("u1", "g-1", { scopes: [DRIVE_FILE_SCOPE] });
    expect(same?.revision).toBe(1);
    expect(same?.scopes).toEqual([DRIVE_FILE_SCOPE, "openid"]);
    expect(invalidated).toEqual(["u1"]);

    // Expanding scopes merges them, bumps revision, and invalidates cached tokens.
    const expanded = await creds.upgradeSameAccount("u1", "g-1", {
      email: "ada-new@example.com",
      scopes: ["openid", "email", BIGQUERY_READONLY_SCOPE],
    });
    expect(expanded?.revision).toBe(2);
    expect(expanded?.email).toBe("ada-new@example.com");
    expect(expanded?.scopes).toEqual(["email", BIGQUERY_READONLY_SCOPE, DRIVE_FILE_SCOPE, "openid"]);
    expect(invalidated).toEqual(["u1", "u1"]);

    // Pending replacement preserves its own scopes and applies them on promotePending.
    await creds.holdPending("u1", {
      googleSub: "g-2",
      email: "grace@example.com",
      refreshToken: "1//tok-2",
      accessToken: "ya29.tok-2",
      expiresIn: 3599,
      scopes: ["openid", "email", BIGQUERY_READONLY_SCOPE],
    });
    const pending = await creds.pending("u1");
    expect(pending?.scopes).toEqual(["email", BIGQUERY_READONLY_SCOPE, "openid"]);

    const promoted = await creds.promotePending("u1");
    expect(promoted?.credential.scopes).toEqual(["email", BIGQUERY_READONLY_SCOPE, "openid"]);
    expect(promoted?.credential.revision).toBe(3);
  });

  it("refuses same-account upgrade without a refresh token if the stored credential is broken or undecryptable", async () => {
    const database = await openDatabase({ kind: "sqlite", path: ":memory:" });
    openDbs.push(database);
    const creds1 = createCredentials(database.db, createAesGcmCipher(KEY));
    await creds1.store("u1", { googleSub: "g-1", email: "ada@example.com", refreshToken: "1//tok-1" });

    // Key changed: upgradeSameAccount detects undecryptable ciphertext, marks it broken, and returns null.
    const credsWrongKey = createCredentials(database.db, createAesGcmCipher(randomBytes(32)));
    expect(await credsWrongKey.upgradeSameAccount("u1", "g-1", { scopes: [BIGQUERY_READONLY_SCOPE] })).toBeNull();
    expect((await credsWrongKey.get("u1"))?.status).toBe("broken");
  });
});
