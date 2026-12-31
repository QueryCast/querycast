import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { helpText, resolveSettings, serverRefreshConfigured, SETTINGS } from "./settings";

const ACCOUNTS = { QUERYCAST_AUTH: "accounts", QUERYCAST_BASE_URL: "https://studio.example.com" };

const ok = (argv: string[], env: Record<string, string | undefined> = {}) => {
  const result = resolveSettings(argv, env);
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result;
};

describe("snapshot settings", () => {
  it("takes the size limit in MB from a flag or QUERYCAST_MAX_SNAPSHOT_MB, flag first", () => {
    expect(ok([], { QUERYCAST_MAX_SNAPSHOT_MB: "50" }).settings.maxSnapshotMb).toBe(50);
    expect(ok(["--max-snapshot-mb", "5"], { QUERYCAST_MAX_SNAPSHOT_MB: "50" }).settings.maxSnapshotMb).toBe(5);
    expect(ok([], { QUERYCAST_MAX_SNAPSHOT_MB: "0.5" }).settings.maxSnapshotMb).toBe(0.5);
  });

  it("rejects a limit that is not a positive number", () => {
    for (const bad of ["0", "-1", "lots"]) {
      const result = resolveSettings([], { QUERYCAST_MAX_SNAPSHOT_MB: bad });
      expect(result.ok).toBe(false);
    }
  });

  it("takes the public base URL without a trailing slash", () => {
    expect(ok([], { QUERYCAST_BASE_URL: "https://studio.example.com/" }).settings.baseUrl).toBe("https://studio.example.com");
    expect(resolveSettings([], { QUERYCAST_BASE_URL: "studio" }).ok).toBe(false);
  });

  it("lists both in --help", () => {
    expect(helpText()).toContain("QUERYCAST_MAX_SNAPSHOT_MB");
    expect(helpText()).toContain("QUERYCAST_BASE_URL");
  });

  it("takes maxRefreshMb from a flag or QUERYCAST_MAX_REFRESH_MB and rejects non-positive sizes", () => {
    expect(ok([], { QUERYCAST_MAX_REFRESH_MB: "20" }).settings.maxRefreshMb).toBe(20);
    expect(ok(["--max-refresh-mb", "5"], { QUERYCAST_MAX_REFRESH_MB: "20" }).settings.maxRefreshMb).toBe(5);
    expect(resolveSettings([], { QUERYCAST_MAX_REFRESH_MB: "0" }).ok).toBe(false);
  });

  it("takes maxShareLinksPerReport from a flag or QUERYCAST_MAX_SHARE_LINKS and rejects non-positive integers", () => {
    expect(ok([], { QUERYCAST_MAX_SHARE_LINKS: "10" }).settings.maxShareLinksPerReport).toBe(10);
    expect(ok(["--max-share-links", "5"], { QUERYCAST_MAX_SHARE_LINKS: "10" }).settings.maxShareLinksPerReport).toBe(5);
    for (const bad of ["0", "-1", "1.5", "many"]) {
      expect(resolveSettings([], { QUERYCAST_MAX_SHARE_LINKS: bad }).ok).toBe(false);
    }
    expect(helpText()).toContain("QUERYCAST_MAX_SHARE_LINKS");
  });
});

describe("usage", () => {
  it("lists every subcommand, including job gc, with what it does", () => {
    const text = helpText();
    expect(text).toMatch(/Usage: querycast \[migrate \| backup <dir> \| restore <dir> \| job gc \| user <action> <email> \| report takedown\|restore <report>\]/);
    for (const command of [
      "migrate",
      "backup <dir>",
      "restore <dir> [--overwrite]",
      "job gc",
      "user add <email> [--name <name>]",
      "user reset-password <email>",
      "user remove <email>",
      "user suspend|unsuspend <email>",
      "report takedown|restore <report id or share link>",
    ]) {
      expect(text).toContain(`  ${command}\n`);
    }
    expect(text).toContain("7 days");
  });
});

describe("settings", () => {
  it("has defaults for everything", () => {
    const { settings, warnings } = ok([]);
    expect(settings).toEqual({
      host: "127.0.0.1",
      port: 8080,
      dataDir: "./querycast-data",
      databaseUrl: null,
      auth: "none",
      baseUrl: null,
      clientIpHeader: "x-forwarded-for",
      authSecret: null,
      passwordSignIn: true,
      googleSignIn: false,
      microsoftClientId: null,
      microsoftClientSecret: null,
      microsoftTenant: "common",
      maxSnapshotMb: 500,
      maxShareLinksPerReport: 20,
      maxRefreshMb: 50,
      queryMemoryMb: 1024,
      queryCacheMb: 5120,
      bigqueryViewLinkPerMin: 120,
      bigqueryViewLinkPerHour: 600,
      bigqueryBindingPerMin: 240,
      bigqueryBindingPerHour: 2000,
      bigqueryBindingMaxInFlight: 16,
      bigqueryViewLinkMaxInFlight: null,
      googleClientId: null,
      googleApiKey: null,
      googleClientSecret: null,
      credentialsKey: null,
      privateNetworks: "allow",
      oidcIssuer: null,
      oidcClientId: null,
      oidcClientSecret: null,
      allowedEmails: [],
      allowedDomains: [],
      workspaces: "shared",
      abuseEmail: null,
      embedOrigins: [],
      blobStore: "local",
      s3Endpoint: null,
      s3Region: "us-east-1",
      s3Bucket: null,
      s3AccessKeyId: null,
      s3SecretAccessKey: null,
      s3SecretAccessKeyFile: null,
      logLevel: "info",
    });
    expect(warnings).toEqual([]);
  });

  it("environment variables override defaults", () => {
    const { settings } = ok([], {
      QUERYCAST_HOST: "localhost",
      QUERYCAST_PORT: "9000",
      QUERYCAST_DATA_DIR: "/srv/data",
      QUERYCAST_DATABASE_URL: "postgres://db/querycast",
      QUERYCAST_LOG_LEVEL: "debug",
    });
    expect(settings).toMatchObject({
      host: "localhost",
      port: 9000,
      dataDir: "/srv/data",
      databaseUrl: "postgres://db/querycast",
      logLevel: "debug",
    });
  });

  it("flags override environment variables, in both spellings", () => {
    const env = { QUERYCAST_PORT: "9000", QUERYCAST_DATA_DIR: "/env" };
    expect(ok(["--port", "7000"], env).settings.port).toBe(7000);
    expect(ok(["--port=7001"], env).settings.port).toBe(7001);
    expect(ok(["--data-dir", "/flag"], env).settings.dataDir).toBe("/flag");
    expect(ok(["--log-level=warn"]).settings.logLevel).toBe("warn");
  });

  it("keeps a private network policy set under its earlier name", () => {
    expect(ok([], { QUERYCAST_POSTGRES_PRIVATE_NETWORKS: "deny" }).settings.privateNetworks).toBe("deny");
    expect(ok([], { QUERYCAST_POSTGRES_PRIVATE_NETWORKS: "deny", QUERYCAST_PRIVATE_NETWORKS: "allow" }).settings.privateNetworks).toBe("allow");
  });

  it("honours PORT and DATABASE_URL as fallbacks below the QUERYCAST_ names", () => {
    expect(ok([], { PORT: "3000" }).settings.port).toBe(3000);
    expect(ok([], { PORT: "3000", QUERYCAST_PORT: "4000" }).settings.port).toBe(4000);
    expect(ok([], { DATABASE_URL: "postgres://x/y" }).settings.databaseUrl).toBe("postgres://x/y");
    expect(ok([], { DATABASE_URL: "postgres://x/y", QUERYCAST_DATABASE_URL: "postgres://z/w" }).settings.databaseUrl).toBe(
      "postgres://z/w",
    );
    expect(ok(["--port", "1234"], { PORT: "3000", QUERYCAST_PORT: "4000" }).settings.port).toBe(1234);
  });

  it("treats empty variables as unset", () => {
    expect(ok([], { QUERYCAST_PORT: "", PORT: "3000" }).settings.port).toBe(3000);
  });

  it("binds every interface by default with accounts, localhost otherwise", () => {
    const withAccounts = ok([], ACCOUNTS).settings;
    expect(withAccounts.auth).toBe("accounts");
    expect(withAccounts.host).toBe("0.0.0.0");
    expect(ok(["--auth", "accounts", "--base-url", "https://studio.example.com"]).settings.host).toBe("0.0.0.0");
    expect(ok([], { ...ACCOUNTS, QUERYCAST_HOST: "10.0.0.5" }).settings.host).toBe("10.0.0.5");
  });

  it("warns, and still binds as asked, when auth is none and the host is not localhost", () => {
    const { settings, warnings } = ok(["--host", "0.0.0.0"]);
    expect(settings.host).toBe("0.0.0.0");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/0\.0\.0\.0/);
    expect(warnings[0]).toMatch(/QUERYCAST_AUTH=accounts/);
  });

  it("does not warn for loopback hosts", () => {
    for (const host of ["127.0.0.1", "localhost", "::1", "127.0.0.2"]) expect(ok(["--host", host]).warnings).toEqual([]);
  });

  it("does not warn about the bind address when sign-in protects it", () => {
    expect(ok([], ACCOUNTS).warnings).toEqual([]);
  });

  it("reads Google OAuth client id and API key from env and flags, warning if only one is set", () => {
    const fromEnv = ok([], {
      QUERYCAST_GOOGLE_CLIENT_ID: " 123-abc.apps.googleusercontent.com ",
      QUERYCAST_GOOGLE_API_KEY: " picker-key ",
    });
    expect(fromEnv.settings).toMatchObject({
      googleClientId: "123-abc.apps.googleusercontent.com",
      googleApiKey: "picker-key",
    });
    expect(fromEnv.warnings).toEqual([]);

    const fromFlags = ok(
      ["--google-client-id", "456-def.apps.googleusercontent.com", "--google-api-key=flag-key"],
      { QUERYCAST_GOOGLE_CLIENT_ID: "env-id", QUERYCAST_GOOGLE_API_KEY: "env-key" },
    );
    expect(fromFlags.settings).toMatchObject({
      googleClientId: "456-def.apps.googleusercontent.com",
      googleApiKey: "flag-key",
    });
    expect(fromFlags.warnings).toEqual([]);

    expect(ok([], { QUERYCAST_GOOGLE_CLIENT_ID: "   ", QUERYCAST_GOOGLE_API_KEY: "   " }).settings).toMatchObject({
      googleClientId: null,
      googleApiKey: null,
    });

    const partial = ok([], { QUERYCAST_GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com" });
    expect(partial.settings.googleClientId).toBe("123-abc.apps.googleusercontent.com");
    expect(partial.settings.googleApiKey).toBeNull();
    expect(partial.warnings).toHaveLength(1);
    expect(partial.warnings[0]).toMatch(/QUERYCAST_GOOGLE_CLIENT_ID/);
    expect(partial.warnings[0]).toMatch(/QUERYCAST_GOOGLE_API_KEY/);
  });

  it("reads the Google client secret and credentials key for server refresh from env and flags", () => {
    const fromEnv = ok([], { QUERYCAST_GOOGLE_CLIENT_SECRET: " GOCSPX-secret ", QUERYCAST_CREDENTIALS_KEY: " /etc/querycast/key " });
    expect(fromEnv.settings).toMatchObject({ googleClientSecret: "GOCSPX-secret", credentialsKey: "/etc/querycast/key" });
    const fromFlags = ok(["--google-client-secret", "flag-secret", "--credentials-key=flag-key"], {});
    expect(fromFlags.settings).toMatchObject({ googleClientSecret: "flag-secret", credentialsKey: "flag-key" });
  });

  it("warns, naming what is missing, when server refresh is half configured", () => {
    const google = { QUERYCAST_GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com", QUERYCAST_GOOGLE_API_KEY: "picker-key" };
    expect(ok([], google).warnings).toEqual([]);
    expect(ok([], { ...google, QUERYCAST_GOOGLE_CLIENT_SECRET: "s", QUERYCAST_CREDENTIALS_KEY: "k" }).warnings).toEqual([]);

    const noKey = ok([], { ...google, QUERYCAST_GOOGLE_CLIENT_SECRET: "s" }).warnings;
    expect(noKey).toHaveLength(1);
    expect(noKey[0]).toMatch(/QUERYCAST_CREDENTIALS_KEY/);
    expect(noKey[0]).not.toMatch(/QUERYCAST_GOOGLE_CLIENT_SECRET/);

    const noSecret = ok([], { ...google, QUERYCAST_CREDENTIALS_KEY: "k" }).warnings;
    expect(noSecret).toHaveLength(1);
    expect(noSecret[0]).toMatch(/QUERYCAST_GOOGLE_CLIENT_SECRET/);

    const noClient = ok([], { QUERYCAST_GOOGLE_CLIENT_SECRET: "s", QUERYCAST_CREDENTIALS_KEY: "k" }).warnings;
    expect(noClient).toHaveLength(1);
    expect(noClient[0]).toMatch(/QUERYCAST_GOOGLE_CLIENT_ID/);
    expect(noClient[0]).not.toMatch(/QUERYCAST_GOOGLE_API_KEY/);

    // BigQuery / Google connect works without QUERYCAST_GOOGLE_API_KEY, emitting an informational note that Sheets Picker stays hidden.
    const withoutApiKey = ok([], {
      QUERYCAST_GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com",
      QUERYCAST_GOOGLE_CLIENT_SECRET: "s",
      QUERYCAST_CREDENTIALS_KEY: "k",
    });
    expect(serverRefreshConfigured(withoutApiKey.settings)).toBe(true);
    expect(withoutApiKey.warnings).toHaveLength(1);
    expect(withoutApiKey.warnings[0]).toMatch(/QUERYCAST_GOOGLE_API_KEY/);
    expect(withoutApiKey.warnings[0]).toMatch(/Picker/i);

    // Partial Google connect without API key warns only about the missing connect setting, not API key.
    const partialConnectNoApiKey = ok([], {
      QUERYCAST_GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com",
      QUERYCAST_GOOGLE_CLIENT_SECRET: "s",
    }).warnings;
    expect(partialConnectNoApiKey).toHaveLength(1);
    expect(partialConnectNoApiKey[0]).toMatch(/QUERYCAST_CREDENTIALS_KEY/);
    expect(partialConnectNoApiKey[0]).not.toMatch(/QUERYCAST_GOOGLE_API_KEY/);
  });

  it("rejects invalid values and unknown flags, naming the setting", () => {
    const failure = (argv: string[], env: Record<string, string> = {}) => {
      const result = resolveSettings(argv, env);
      if (result.ok) throw new Error("expected failure");
      return result.errors.join("\n");
    };
    expect(failure(["--port", "abc"])).toMatch(/port/i);
    expect(failure([], { QUERYCAST_PORT: "70000" })).toMatch(/QUERYCAST_PORT/);
    expect(failure(["--log-level", "loud"])).toMatch(/log-level/);
    expect(failure(["--auth", "magic"])).toMatch(/auth/);
    expect(failure(["--nope"])).toMatch(/--nope/);
    expect(failure(["--port"])).toMatch(/--port/);
  });

  it("reports --help and -h", () => {
    for (const flag of ["--help", "-h"]) {
      const result = resolveSettings([flag], {});
      expect(result).toEqual({ ok: false, help: true, errors: [] });
    }
  });

  it("--help lists every setting with its flag, variable and default", () => {
    const text = helpText();
    for (const setting of SETTINGS) {
      expect(text).toContain(`--${setting.flag}`);
      expect(text).toContain(setting.env);
      expect(text).toContain(setting.defaultText);
    }
    expect(text).toContain("PORT");
    expect(text).toContain("DATABASE_URL");
    expect(text).toContain("127.0.0.1");
    expect(text).toContain("8080");
    expect(text).toContain("./querycast-data");
    expect(text).toContain("migrate");
    expect(text).toContain("backup <dir>");
  });
});

describe("sign-in settings", () => {
  const OIDC = { ...ACCOUNTS, QUERYCAST_OIDC_ISSUER: "https://id.example.com", QUERYCAST_OIDC_CLIENT_ID: "querycast" };
  const failure = (argv: string[], env: Record<string, string> = {}) => {
    const result = resolveSettings(argv, env);
    if (result.ok) throw new Error("expected failure");
    return result.errors.join("\n");
  };

  it("needs the server's public URL with accounts", () => {
    expect(failure([], { QUERYCAST_AUTH: "accounts" })).toContain("QUERYCAST_BASE_URL");
  });

  it("signs in with a password by default, and needs some way to sign in", () => {
    expect(ok([], ACCOUNTS).settings).toMatchObject({ passwordSignIn: true, googleSignIn: false, microsoftClientId: null, oidcIssuer: null });
    expect(failure([], { ...ACCOUNTS, QUERYCAST_PASSWORD_SIGN_IN: "false" })).toContain("a way to sign in");
    expect(ok([], { ...OIDC, QUERYCAST_PASSWORD_SIGN_IN: "false", QUERYCAST_ALLOWED_EMAILS: "ada@example.com" }).settings.passwordSignIn).toBe(false);
    expect(failure([], { ...ACCOUNTS, QUERYCAST_PASSWORD_SIGN_IN: "maybe" })).toContain("QUERYCAST_PASSWORD_SIGN_IN");
  });

  it("takes the auth secret only when it is at least 32 characters", () => {
    expect(ok([], { ...ACCOUNTS, QUERYCAST_AUTH_SECRET: "x".repeat(32) }).settings.authSecret).toBe("x".repeat(32));
    expect(failure([], { ...ACCOUNTS, QUERYCAST_AUTH_SECRET: "too-short" })).toContain("QUERYCAST_AUTH_SECRET");
  });

  it("takes the OpenID Connect issuer exactly as given, the client and the allow-lists, normalising the lists", () => {
    const { settings } = ok([], {
      ...OIDC,
      QUERYCAST_OIDC_ISSUER: "https://tenant.example.com/",
      QUERYCAST_OIDC_CLIENT_SECRET: " s3cret ",
      QUERYCAST_ALLOWED_EMAILS: " Ada@Example.com, grace@example.org ,,",
      QUERYCAST_ALLOWED_DOMAINS: "Example.NET @example.edu",
    });
    expect(settings).toMatchObject({ auth: "accounts", oidcIssuer: "https://tenant.example.com/", oidcClientId: "querycast", oidcClientSecret: "s3cret" });
    expect(settings.allowedEmails).toEqual(["ada@example.com", "grace@example.org"]);
    expect(settings.allowedDomains).toEqual(["example.net", "example.edu"]);
  });

  it("needs the OpenID Connect issuer and client id together", () => {
    expect(failure([], { ...OIDC, QUERYCAST_OIDC_ISSUER: "", QUERYCAST_ALLOWED_EMAILS: "a@b.com" })).toContain("QUERYCAST_OIDC_ISSUER");
    expect(failure([], { ...OIDC, QUERYCAST_OIDC_CLIENT_ID: "", QUERYCAST_ALLOWED_EMAILS: "a@b.com" })).toContain("QUERYCAST_OIDC_CLIENT_ID");
    expect(failure([], { ...OIDC, QUERYCAST_OIDC_ISSUER: "id.example.com", QUERYCAST_ALLOWED_EMAILS: "a@b.com" })).toContain("QUERYCAST_OIDC_ISSUER");
  });

  it("needs Google's client id and secret for Google sign-in, and both Microsoft settings for Microsoft sign-in", () => {
    const allowed = { ...ACCOUNTS, QUERYCAST_ALLOWED_DOMAINS: "example.com" };
    expect(failure([], { ...allowed, QUERYCAST_GOOGLE_SIGN_IN: "true", QUERYCAST_GOOGLE_CLIENT_ID: "id" })).toContain("QUERYCAST_GOOGLE_CLIENT_SECRET");
    expect(ok([], { ...allowed, QUERYCAST_GOOGLE_SIGN_IN: "true", QUERYCAST_GOOGLE_CLIENT_ID: "id", QUERYCAST_GOOGLE_CLIENT_SECRET: "s" }).settings.googleSignIn).toBe(true);
    expect(failure([], { ...allowed, QUERYCAST_MICROSOFT_CLIENT_ID: "id" })).toContain("QUERYCAST_MICROSOFT_CLIENT_SECRET");
    const microsoft = ok([], { ...allowed, QUERYCAST_MICROSOFT_CLIENT_ID: "id", QUERYCAST_MICROSOFT_CLIENT_SECRET: "s", QUERYCAST_MICROSOFT_TENANT: "organizations" }).settings;
    expect(microsoft).toMatchObject({ microsoftClientId: "id", microsoftClientSecret: "s", microsoftTenant: "organizations" });
  });

  it("refuses to start a sign-in provider with no allow-list, naming both settings; password sign-in alone needs none", () => {
    const providers: Record<string, string>[] = [
      { QUERYCAST_OIDC_ISSUER: "https://id.example.com", QUERYCAST_OIDC_CLIENT_ID: "querycast" },
      { QUERYCAST_GOOGLE_SIGN_IN: "true", QUERYCAST_GOOGLE_CLIENT_ID: "id", QUERYCAST_GOOGLE_CLIENT_SECRET: "s" },
      { QUERYCAST_MICROSOFT_CLIENT_ID: "id", QUERYCAST_MICROSOFT_CLIENT_SECRET: "s" },
    ];
    for (const provider of providers) {
      const message = failure(["--workspaces", "personal"], { ...ACCOUNTS, ...provider });
      expect(message).toContain("QUERYCAST_ALLOWED_EMAILS");
      expect(message).toContain("QUERYCAST_ALLOWED_DOMAINS");
    }
    expect(failure([], { ...OIDC, QUERYCAST_ALLOWED_EMAILS: " , " })).toContain("QUERYCAST_ALLOWED_DOMAINS");
    expect(ok([], ACCOUNTS).settings).toMatchObject({ allowedEmails: [], allowedDomains: [] });
  });

  it("refuses sign-in settings when sign-in is off", () => {
    const { QUERYCAST_AUTH: _auth, ...withoutAuth } = OIDC;
    expect(failure([], withoutAuth)).toContain("QUERYCAST_AUTH=accounts");
    expect(failure([], { QUERYCAST_ALLOWED_DOMAINS: "example.com" })).toContain("QUERYCAST_AUTH=accounts");
  });

  it("rejects allow-list entries that are not an email or a domain", () => {
    expect(failure([], { ...OIDC, QUERYCAST_ALLOWED_EMAILS: "ada" })).toContain("QUERYCAST_ALLOWED_EMAILS");
    expect(failure([], { ...OIDC, QUERYCAST_ALLOWED_DOMAINS: "ada@example.com" })).toContain("QUERYCAST_ALLOWED_DOMAINS");
  });

  it("takes * in the domain list as any verified email, the explicit open sign-up", () => {
    expect(ok(["--workspaces", "personal"], { ...OIDC, QUERYCAST_ALLOWED_DOMAINS: "*" }).settings.allowedDomains).toEqual(["*"]);
    expect(failure([], { ...OIDC, QUERYCAST_ALLOWED_DOMAINS: "*.example.com" })).toContain("QUERYCAST_ALLOWED_DOMAINS");
    expect(failure([], { ...OIDC, QUERYCAST_ALLOWED_EMAILS: "*" })).toContain("QUERYCAST_ALLOWED_EMAILS");
  });

  it("takes embed origins, or * for any site, and refuses anything else that would land in the frame-ancestors header", () => {
    expect(ok([], { ...ACCOUNTS, QUERYCAST_EMBED_ORIGINS: "https://Intranet.example.com/, https://*.example.org http://localhost:8080" }).settings.embedOrigins).toEqual([
      "https://intranet.example.com",
      "https://*.example.org",
      "http://localhost:8080",
    ]);
    expect(ok(["--embed-origins", "*"], ACCOUNTS).settings.embedOrigins).toEqual(["*"]);
    for (const bad of ["intranet.example.com", "https://example.com/wiki", "https://example.com;script-src", "'self'", "data:", "https://*", "/,not-an-origin;invalid", "https://example.com:99999"]) {
      expect(failure([], { ...ACCOUNTS, QUERYCAST_EMBED_ORIGINS: bad }), bad).toContain("QUERYCAST_EMBED_ORIGINS");
    }
    expect(failure([], { QUERYCAST_EMBED_ORIGINS: "*" })).toContain("QUERYCAST_AUTH=accounts");
  });

  it("puts everyone in one shared workspace unless told otherwise, and refuses personal workspaces without accounts", () => {
    expect(ok([], ACCOUNTS).settings.workspaces).toBe("shared");
    expect(ok(["--workspaces", "personal"], ACCOUNTS).settings.workspaces).toBe("personal");
    expect(failure(["--workspaces", "personal"], {})).toContain("--auth accounts");
    expect(failure([], { ...ACCOUNTS, QUERYCAST_WORKSPACES: "team" })).toContain("QUERYCAST_WORKSPACES");
  });

  it("lists the new settings in --help and in the self-hosting guide's settings table", () => {
    const readme = readFileSync(join(import.meta.dir, "..", "docs", "user", "self-hosting.md"), "utf8");
    for (const setting of SETTINGS) {
      expect(helpText()).toContain(setting.env);
      expect(readme).toContain(`| \`--${setting.flag}\` | \`${setting.env}\``);
    }
    expect(helpText()).toMatch(/accounts/);
  });
});

describe("blob store settings", () => {
  const S3 = {
    QUERYCAST_BLOB_STORE: "s3",
    QUERYCAST_S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com/",
    QUERYCAST_S3_BUCKET: "querycast-blobs",
    QUERYCAST_S3_ACCESS_KEY_ID: "key-id",
    QUERYCAST_S3_SECRET_ACCESS_KEY: "secret",
  };
  const failure = (argv: string[], env: Record<string, string>) => {
    const result = resolveSettings(argv, env);
    if (result.ok) throw new Error("expected the settings to be refused");
    return result.errors.join("\n");
  };

  it("stores blobs on local disk when nothing is set, as before", () => {
    const { settings } = ok([]);
    expect(settings.blobStore).toBe("local");
    expect(settings.s3Bucket).toBeNull();
  });

  it("takes the bucket settings with --blob-store s3, defaulting the region and trimming the endpoint's slash", () => {
    const { settings } = ok([], S3);
    expect(settings).toMatchObject({
      blobStore: "s3",
      s3Endpoint: "https://acct.r2.cloudflarestorage.com",
      s3Region: "us-east-1",
      s3Bucket: "querycast-blobs",
      s3AccessKeyId: "key-id",
      s3SecretAccessKey: "secret",
      s3SecretAccessKeyFile: null,
    });
    expect(ok(["--s3-region", "auto"], S3).settings.s3Region).toBe("auto");
    const fromFile = { ...S3, QUERYCAST_S3_SECRET_ACCESS_KEY: "", QUERYCAST_S3_SECRET_ACCESS_KEY_FILE: "/run/secrets/s3" };
    expect(ok([], fromFile).settings).toMatchObject({ s3SecretAccessKey: null, s3SecretAccessKeyFile: "/run/secrets/s3" });
  });

  it("refuses to start s3 with settings missing, naming every one", () => {
    const errors = failure(["--blob-store", "s3"], {});
    for (const env of ["QUERYCAST_S3_ENDPOINT", "QUERYCAST_S3_BUCKET", "QUERYCAST_S3_ACCESS_KEY_ID", "QUERYCAST_S3_SECRET_ACCESS_KEY"]) {
      expect(errors).toContain(env);
    }
  });

  it("refuses contradictory settings: the secret twice, or bucket settings with the local store", () => {
    expect(failure([], { ...S3, QUERYCAST_S3_SECRET_ACCESS_KEY_FILE: "/run/secrets/s3" })).toMatch(/QUERYCAST_S3_SECRET_ACCESS_KEY.*QUERYCAST_S3_SECRET_ACCESS_KEY_FILE/);
    const { QUERYCAST_BLOB_STORE: _store, ...withoutStore } = S3;
    expect(failure([], withoutStore)).toMatch(/QUERYCAST_BLOB_STORE=s3/);
    expect(failure(["--blob-store", "local"], { QUERYCAST_S3_BUCKET: "querycast-blobs" })).toContain("QUERYCAST_S3_BUCKET");
  });

  it("rejects an unknown store, a bad endpoint, region or bucket name, naming the setting", () => {
    expect(failure([], { QUERYCAST_BLOB_STORE: "gcs" })).toContain("QUERYCAST_BLOB_STORE");
    expect(failure([], { ...S3, QUERYCAST_S3_ENDPOINT: "r2.example.com" })).toContain("QUERYCAST_S3_ENDPOINT");
    expect(failure([], { ...S3, QUERYCAST_S3_ENDPOINT: "https://r2.example.com/?x=1" })).toContain("QUERYCAST_S3_ENDPOINT");
    // Shaped like a URL but not one (a port that isn't a number, an unclosed IPv6 host), or carrying credentials.
    for (const endpoint of ["https://minio:abc", "https://[::1:9000", "https://key:secret@minio.example.com"]) {
      expect(failure([], { ...S3, QUERYCAST_S3_ENDPOINT: endpoint })).toContain("QUERYCAST_S3_ENDPOINT");
    }
    expect(failure([], { ...S3, QUERYCAST_S3_REGION: "US East" })).toContain("QUERYCAST_S3_REGION");
    expect(failure([], { ...S3, QUERYCAST_S3_BUCKET: "My_Bucket" })).toContain("QUERYCAST_S3_BUCKET");
  });

  it("lists the blob store settings in --help", () => {
    for (const flag of ["--blob-store", "--s3-endpoint", "--s3-region", "--s3-bucket", "--s3-access-key-id", "--s3-secret-access-key", "--s3-secret-access-key-file"]) {
      expect(helpText()).toContain(flag);
    }
  });
});
