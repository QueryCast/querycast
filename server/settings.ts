/**
 * Flags over `QUERYCAST_*` environment variables over defaults; there is no config file. `resolveSettings` reads
 * nothing from the process, so tests pass argv and env in. `--help` is generated from `SETTINGS`.
 */

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export const AUTH_MODES = ["none", "accounts"] as const;
export type AuthMode = (typeof AUTH_MODES)[number];
export const WORKSPACE_MODES = ["shared", "personal"] as const;
export type WorkspaceMode = (typeof WORKSPACE_MODES)[number];
export const PRIVATE_NETWORK_POLICIES = ["allow", "deny"] as const;
export type PrivateNetworkPolicy = (typeof PRIVATE_NETWORK_POLICIES)[number];
export const BLOB_STORES = ["local", "s3"] as const;
export type BlobStoreKind = (typeof BLOB_STORES)[number];

export type Settings = {
  host: string;
  port: number;
  dataDir: string;
  /** `null`: a SQLite file in the data dir. */
  databaseUrl: string | null;
  auth: AuthMode;
  /** The public origin of the server: sign-in redirects and signed links point at it. Required with `accounts`. */
  baseUrl: string | null;
  /** The header naming the client behind a proxy. Only used with `baseUrl`. */
  clientIpHeader: string;
  /** `null`: a random secret kept in the data dir. Servers sharing a database need the same one. */
  authSecret: string | null;
  passwordSignIn: boolean;
  /** Uses the Google client below. */
  googleSignIn: boolean;
  microsoftClientId: string | null;
  microsoftClientSecret: string | null;
  /** `common`, `organizations`, `consumers` or a tenant id. */
  microsoftTenant: string;
  maxSnapshotMb: number;
  maxShareLinksPerReport: number;
  maxRefreshMb: number;
  /** For the DuckDB engine that reads and queries files and sheets. */
  queryMemoryMb: number;
  queryCacheMb: number;
  /** Cache-miss rate limits. */
  bigqueryViewLinkPerMin: number;
  bigqueryViewLinkPerHour: number;
  bigqueryBindingPerMin: number;
  bigqueryBindingPerHour: number;
  bigqueryBindingMaxInFlight: number;
  /** `null` means half the binding's cap. */
  bigqueryViewLinkMaxInFlight: number | null;
  googleClientId: string | null;
  googleApiKey: string | null;
  googleClientSecret: string | null;
  /** The key itself, or the path of a file holding it. */
  credentialsKey: string | null;
  /** Whether data sources on a host someone typed may connect to loopback and private addresses. */
  privateNetworks: PrivateNetworkPolicy;
  /** Exactly as its tokens' `iss` names it. */
  oidcIssuer: string | null;
  oidcClientId: string | null;
  /** `null`: a public client, which proves itself with PKCE alone. */
  oidcClientSecret: string | null;
  allowedEmails: string[];
  /** Lowercase, no `@`. */
  allowedDomains: string[];
  workspaces: WorkspaceMode;
  abuseEmail: string | null;
  /** Sites that may frame view links whose owner allowed embedding; `*` is any site. Empty: embedding is off. */
  embedOrigins: string[];
  blobStore: BlobStoreKind;
  /** Browsers reach this origin too: presigned URLs point at it. */
  s3Endpoint: string | null;
  /** R2 takes `auto`. */
  s3Region: string;
  s3Bucket: string | null;
  s3AccessKeyId: string | null;
  /** Exactly one of this and `s3SecretAccessKeyFile` is set with `s3`. */
  s3SecretAccessKey: string | null;
  s3SecretAccessKeyFile: string | null;
  logLevel: LogLevel;
};

export type ResolveResult =
  | { ok: true; settings: Settings; warnings: string[] }
  | { ok: false; help: boolean; errors: string[] };

type Raw = Partial<Record<keyof Settings, string>>;

const listOf = (value: string | undefined, domain = false): string[] =>
  (value ?? "")
    .split(/[\s,]+/)
    .map((entry) => entry.trim().toLowerCase())
    .map((entry) => (domain ? entry.replace(/^@/, "") : entry))
    .filter(Boolean);

const EMAIL = /^[^\s@]+@[^\s@]+$/;
const BOOLEAN = (value: string) => (/^(true|false)$/i.test(value) ? null : "must be true or false");
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
/** Any verified email may sign in: open sign-up has to be asked for out loud. */
export const ANY_DOMAIN = "*";
/** Goes into a `frame-ancestors` header as is, so nothing but a scheme, a host (optionally `*.`) and a port. */
const ORIGIN = /^https?:\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:(?<port>\d{1,5}))?$/;
const ANY_ORIGIN = "*";
const originsOf = (value: string | undefined) => listOf(value).map((entry) => entry.replace(/(.)\/$/, "$1"));
const isOrigin = (entry: string) => {
  const port = ORIGIN.exec(entry)?.groups?.port;
  return entry === ANY_ORIGIN || (ORIGIN.test(entry) && (port === undefined || (Number(port) >= 1 && Number(port) <= 65535)));
};

type SettingDef = {
  key: keyof Settings;
  flag: string;
  env: string;
  /** Used when `env` is unset: a plain variable some platforms inject, or an earlier name. */
  fallbackEnv?: string;
  defaultText: string;
  description: string;
  validate?: (value: string) => string | null;
};

export const SETTINGS: readonly SettingDef[] = [
  {
    key: "host",
    flag: "host",
    env: "QUERYCAST_HOST",
    defaultText: "127.0.0.1 (0.0.0.0 with --auth accounts)",
    description: "Address to listen on.",
  },
  {
    key: "port",
    flag: "port",
    env: "QUERYCAST_PORT",
    fallbackEnv: "PORT",
    defaultText: "8080",
    description: "Port to listen on.",
    validate: (value) => (/^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535 ? null : "must be a port number (1-65535)"),
  },
  {
    key: "dataDir",
    flag: "data-dir",
    env: "QUERYCAST_DATA_DIR",
    defaultText: "./querycast-data",
    description: "Folder for the SQLite file and everything else the server stores.",
  },
  {
    key: "databaseUrl",
    flag: "database-url",
    env: "QUERYCAST_DATABASE_URL",
    fallbackEnv: "DATABASE_URL",
    defaultText: "a SQLite file in the data dir",
    description: "postgres://... selects Postgres.",
  },
  {
    key: "auth",
    flag: "auth",
    env: "QUERYCAST_AUTH",
    defaultText: "none",
    description:
      "none: no sign-in, localhost only. accounts: everyone signs in with their own account, with a password or through Google, Microsoft or an OpenID Connect provider. Needs --base-url.",
    validate: (value) => ((AUTH_MODES as readonly string[]).includes(value) ? null : `must be one of ${AUTH_MODES.join(", ")}`),
  },
  {
    key: "baseUrl",
    flag: "base-url",
    env: "QUERYCAST_BASE_URL",
    defaultText: "unset (required with --auth accounts; links use the address the page was opened at)",
    description:
      "Public URL of this server, e.g. https://reports.example.com. Sign-in redirects and signed links point at it. Setting it also tells the server it sits behind a reverse proxy; see --client-ip-header.",
    validate: (value) => (/^https?:\/\/[^\s/]+(\/\S*)?$/i.test(value) ? null : "must be a URL starting with http:// or https://"),
  },
  {
    key: "clientIpHeader",
    flag: "client-ip-header",
    env: "QUERYCAST_CLIENT_IP_HEADER",
    defaultText: "X-Forwarded-For",
    description:
      "Header the reverse proxy puts the client's address in, for sign-in rate limits. Its last entry counts. Name only a header the proxy always sets itself, or clients can choose their own address.",
    validate: (value) => (/^[a-z0-9-]+$/i.test(value) ? null : "must be a header name, such as X-Real-IP"),
  },
  {
    key: "authSecret",
    flag: "auth-secret",
    env: "QUERYCAST_AUTH_SECRET",
    defaultText: "unset (a random secret kept in the data dir)",
    description:
      "Signs sign-in sessions: at least 32 characters (openssl rand -base64 32). Servers that share one database need the same secret (prefer the environment variable: flags show up in process listings).",
    validate: (value) => (value.trim().length >= 32 ? null : "must be at least 32 characters"),
  },
  {
    key: "passwordSignIn",
    flag: "password-sign-in",
    env: "QUERYCAST_PASSWORD_SIGN_IN",
    defaultText: "true",
    description: "With --auth accounts: let people sign in with an email address and password. Accounts are added with `querycast user add`.",
    validate: BOOLEAN,
  },
  {
    key: "maxSnapshotMb",
    flag: "max-snapshot-mb",
    env: "QUERYCAST_MAX_SNAPSHOT_MB",
    defaultText: "500",
    description: "Largest data snapshot, in MB: what a file's data takes once stored, which is usually much less than the file. A file over 4 times this is refused unread.",
    validate: (value) => (/^\d+(\.\d+)?$/.test(value) && Number(value) > 0 ? null : "must be a number of megabytes greater than 0"),
  },
  {
    key: "maxRefreshMb",
    flag: "max-refresh-mb",
    env: "QUERYCAST_MAX_REFRESH_MB",
    defaultText: "50",
    description: "Largest Google Sheet the server reads, in MB. Bigger sheets are refused before they are parsed.",
    validate: (value) => (/^\d+(\.\d+)?$/.test(value) && Number(value) > 0 ? null : "must be a number of megabytes greater than 0"),
  },
  {
    key: "queryMemoryMb",
    flag: "query-memory-mb",
    env: "QUERYCAST_QUERY_MEMORY_MB",
    defaultText: "1024",
    description: "Memory for queries on files and sheets, in MB. Bigger queries spill to the data dir. Reading a new file or preparing its data briefly takes up to one and a half times as much again.",
    validate: (value) => (/^\d+$/.test(value) && Number(value) >= 128 ? null : "must be a whole number of megabytes, at least 128"),
  },
  {
    key: "queryCacheMb",
    flag: "query-cache-mb",
    env: "QUERYCAST_QUERY_CACHE_MB",
    defaultText: "5120",
    description: "Disk space in the data dir for prepared copies of files and sheets, in MB. They are rebuilt when needed.",
    validate: (value) => (/^\d+$/.test(value) && Number(value) >= 1 ? null : "must be a positive integer"),
  },
  {
    key: "maxShareLinksPerReport",
    flag: "max-share-links",
    env: "QUERYCAST_MAX_SHARE_LINKS",
    defaultText: "20",
    description: "Maximum number of share links per report.",
    validate: (value) => (/^\d+$/.test(value) && Number(value) >= 1 ? null : "must be a positive integer"),
  },
  {
    key: "bigqueryViewLinkPerMin",
    flag: "bigquery-view-link-per-min",
    env: "QUERYCAST_BIGQUERY_VIEW_LINK_PER_MIN",
    defaultText: "120",
    description: "Maximum uncached BigQuery queries per minute per viewer (view link or a viewer who can't edit).",
    validate: (value) => (/^\d+$/.test(value) && Number(value) >= 1 ? null : "must be a positive integer"),
  },
  {
    key: "bigqueryViewLinkPerHour",
    flag: "bigquery-view-link-per-hour",
    env: "QUERYCAST_BIGQUERY_VIEW_LINK_PER_HOUR",
    defaultText: "600",
    description: "Maximum uncached BigQuery queries per hour per viewer (view link or a viewer who can't edit).",
    validate: (value) => (/^\d+$/.test(value) && Number(value) >= 1 ? null : "must be a positive integer"),
  },
  {
    key: "bigqueryBindingPerMin",
    flag: "bigquery-binding-per-min",
    env: "QUERYCAST_BIGQUERY_BINDING_PER_MIN",
    defaultText: "240",
    description: "Maximum uncached BigQuery queries per minute per BigQuery binding.",
    validate: (value) => (/^\d+$/.test(value) && Number(value) >= 1 ? null : "must be a positive integer"),
  },
  {
    key: "bigqueryBindingPerHour",
    flag: "bigquery-binding-per-hour",
    env: "QUERYCAST_BIGQUERY_BINDING_PER_HOUR",
    defaultText: "2000",
    description: "Maximum uncached BigQuery queries per hour per BigQuery binding.",
    validate: (value) => (/^\d+$/.test(value) && Number(value) >= 1 ? null : "must be a positive integer"),
  },
  {
    key: "bigqueryBindingMaxInFlight",
    flag: "bigquery-binding-max-inflight",
    env: "QUERYCAST_BIGQUERY_BINDING_MAX_INFLIGHT",
    defaultText: "16",
    description: "Maximum concurrent in-flight BigQuery queries per binding.",
    validate: (value) => (/^\d+$/.test(value) && Number(value) >= 1 ? null : "must be a positive integer"),
  },
  {
    key: "bigqueryViewLinkMaxInFlight",
    flag: "bigquery-view-link-max-inflight",
    env: "QUERYCAST_BIGQUERY_VIEW_LINK_MAX_INFLIGHT",
    defaultText: "half the binding's in-flight cap (8)",
    description: "Maximum concurrent in-flight BigQuery queries one viewer may hold on one binding.",
    validate: (value) => (/^\d+$/.test(value) && Number(value) >= 1 ? null : "must be a positive integer"),
  },
  {
    key: "googleClientId",
    flag: "google-client-id",
    env: "QUERYCAST_GOOGLE_CLIENT_ID",
    defaultText: "unset (private sheets hidden)",
    description: "Google OAuth 2.0 client id for private Google Sheets.",
  },
  {
    key: "googleApiKey",
    flag: "google-api-key",
    env: "QUERYCAST_GOOGLE_API_KEY",
    defaultText: "unset",
    description: "Google Picker API key for private Google Sheets.",
  },
  {
    key: "googleClientSecret",
    flag: "google-client-secret",
    env: "QUERYCAST_GOOGLE_CLIENT_SECRET",
    defaultText: "unset (server refresh of private sheets off)",
    description:
      "Google OAuth client secret, so the server can keep private sheets up to date with the author's connected Google account. Needs --credentials-key too (prefer the environment variable: flags show up in process listings).",
  },
  {
    key: "credentialsKey",
    flag: "credentials-key",
    env: "QUERYCAST_CREDENTIALS_KEY",
    defaultText: "unset (server refresh of private sheets, and PostgreSQL, ClickHouse, MySQL and SQL Server sources, off)",
    description:
      "The key that encrypts stored Google tokens and database connections: 32 bytes as base64 or hex (openssl rand -base64 32), or the path of a file holding it, outside the data dir. Never in the database or backups; changing it means everyone reconnects Google and re-adds their database connections.",
  },
  {
    key: "privateNetworks",
    flag: "private-networks",
    env: "QUERYCAST_PRIVATE_NETWORKS",
    // Its name while PostgreSQL was the only source with one: a stored "deny" must keep denying.
    fallbackEnv: "QUERYCAST_POSTGRES_PRIVATE_NETWORKS",
    defaultText: "deny with --workspaces personal, otherwise allow",
    description:
      "Whether data sources such as PostgreSQL, MySQL and SQL Server may connect to private and loopback addresses (10.0.0.0/8, 192.168.0.0/16, 127.0.0.1 and so on). deny keeps people who sign up on a hosted server out of its own network. Link-local and cloud metadata addresses are always refused.",
    validate: (value) =>
      (PRIVATE_NETWORK_POLICIES as readonly string[]).includes(value) ? null : `must be one of ${PRIVATE_NETWORK_POLICIES.join(", ")}`,
  },
  {
    key: "googleSignIn",
    flag: "google-sign-in",
    env: "QUERYCAST_GOOGLE_SIGN_IN",
    defaultText: "false",
    description: "With --auth accounts: let people sign in with Google, using --google-client-id and --google-client-secret.",
    validate: BOOLEAN,
  },
  {
    key: "microsoftClientId",
    flag: "microsoft-client-id",
    env: "QUERYCAST_MICROSOFT_CLIENT_ID",
    defaultText: "unset (Microsoft sign-in off)",
    description: "With --auth accounts: the application (client) id of a Microsoft Entra app registration, to let people sign in with Microsoft.",
  },
  {
    key: "microsoftClientSecret",
    flag: "microsoft-client-secret",
    env: "QUERYCAST_MICROSOFT_CLIENT_SECRET",
    defaultText: "unset (required with --microsoft-client-id)",
    description: "A client secret of that app registration (prefer the environment variable: flags show up in process listings).",
  },
  {
    key: "microsoftTenant",
    flag: "microsoft-tenant",
    env: "QUERYCAST_MICROSOFT_TENANT",
    defaultText: "common",
    description: "Which Microsoft accounts may sign in: common (any), organizations (work and school), consumers (personal) or one tenant id.",
    validate: (value) => (/^[A-Za-z0-9.-]+$/.test(value) ? null : "must be common, organizations, consumers or a tenant id"),
  },
  {
    key: "oidcIssuer",
    flag: "oidc-issuer",
    env: "QUERYCAST_OIDC_ISSUER",
    defaultText: "unset (OpenID Connect sign-in off)",
    description: "With --auth accounts: the issuer URL of an OpenID Connect provider (Authentik, Keycloak, Okta, Pocket ID...), exactly as its tokens name it.",
    validate: (value) => (/^https?:\/\/[^\s/]+(\/\S*)?$/i.test(value) ? null : "must be a URL starting with http:// or https://"),
  },
  {
    key: "oidcClientId",
    flag: "oidc-client-id",
    env: "QUERYCAST_OIDC_CLIENT_ID",
    defaultText: "unset (required with --oidc-issuer)",
    description: "The client id registered with that provider for this server.",
  },
  {
    key: "oidcClientSecret",
    flag: "oidc-client-secret",
    env: "QUERYCAST_OIDC_CLIENT_SECRET",
    defaultText: "unset (a public client using PKCE)",
    description: "The client's secret, for a confidential client (prefer the environment variable: flags show up in process listings).",
  },
  {
    key: "allowedEmails",
    flag: "allowed-emails",
    env: "QUERYCAST_ALLOWED_EMAILS",
    defaultText: "unset",
    description: "With --auth accounts: email addresses that may sign in, separated by commas. Required with Google, Microsoft or OpenID Connect sign-in.",
    validate: (value) => {
      const bad = listOf(value).find((entry) => !EMAIL.test(entry));
      return bad ? `has "${bad}", which is not an email address` : null;
    },
  },
  {
    key: "allowedDomains",
    flag: "allowed-domains",
    env: "QUERYCAST_ALLOWED_DOMAINS",
    defaultText: "unset",
    description:
      "With --auth accounts: domains whose email addresses may sign in, separated by commas, e.g. example.com. * lets any verified email sign in (open sign-up).",
    validate: (value) => {
      const bad = listOf(value, true).find((entry) => entry !== ANY_DOMAIN && !DOMAIN.test(entry));
      return bad ? `has "${bad}", which is not a domain` : null;
    },
  },
  {
    key: "workspaces",
    flag: "workspaces",
    env: "QUERYCAST_WORKSPACES",
    defaultText: "shared",
    description:
      "With --auth accounts: shared puts everyone allowed in one workspace (self-host). personal gives each user a workspace of their own on first sign-in (hosted).",
    validate: (value) => ((WORKSPACE_MODES as readonly string[]).includes(value) ? null : `must be one of ${WORKSPACE_MODES.join(", ")}`),
  },
  {
    key: "abuseEmail",
    flag: "abuse-email",
    env: "QUERYCAST_ABUSE_EMAIL",
    defaultText: "unset (no link)",
    description: "Where view links' \"Report abuse\" link sends email.",
    validate: (value) => (/^[^\s@?&#/:]+@[^\s@?&#/:]+$/.test(value) ? null : "must be an email address"),
  },
  {
    key: "embedOrigins",
    flag: "embed-origins",
    env: "QUERYCAST_EMBED_ORIGINS",
    defaultText: "unset (embedding off)",
    description:
      "With --auth accounts: sites that may embed view links whose owner allowed it, separated by commas, e.g. https://intranet.example.com,https://*.example.org. * lets any site embed them.",
    validate: (value) => {
      const bad = originsOf(value).find((entry) => !isOrigin(entry));
      return bad === undefined ? null : `has "${bad}", which is not an origin such as https://intranet.example.com`;
    },
  },
  {
    key: "blobStore",
    flag: "blob-store",
    env: "QUERYCAST_BLOB_STORE",
    defaultText: "local",
    description:
      "Where data snapshots and images are stored. local: the blobs folder in the data dir. s3: an S3-compatible bucket (Cloudflare R2, MinIO, AWS S3), set with the --s3-* settings; browsers upload and download straight to and from it.",
    validate: (value) => ((BLOB_STORES as readonly string[]).includes(value) ? null : `must be one of ${BLOB_STORES.join(", ")}`),
  },
  {
    key: "s3Endpoint",
    flag: "s3-endpoint",
    env: "QUERYCAST_S3_ENDPOINT",
    defaultText: "unset (required with --blob-store s3)",
    description:
      "The bucket's S3 API address, which browsers must reach too: e.g. https://<account id>.r2.cloudflarestorage.com, https://s3.<region>.amazonaws.com or https://minio.example.com.",
    validate: (value) => (isBucketEndpoint(value) ? null : "must be a URL starting with http:// or https://, with no query"),
  },
  {
    key: "s3Region",
    flag: "s3-region",
    env: "QUERYCAST_S3_REGION",
    defaultText: "us-east-1",
    description: "The bucket's region (auto on R2; R2 and MinIO also accept us-east-1).",
    validate: (value) => (/^[a-z0-9-]+$/.test(value) ? null : "must be a region name such as us-east-1 or auto"),
  },
  {
    key: "s3Bucket",
    flag: "s3-bucket",
    env: "QUERYCAST_S3_BUCKET",
    defaultText: "unset (required with --blob-store s3)",
    description: "The bucket to store blobs in. Give QueryCast a bucket of its own: gc deletes unused blobs in it.",
    validate: (value) => (/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value) ? null : "must be a bucket name: 3-63 lowercase letters, digits, dots and hyphens"),
  },
  {
    key: "s3AccessKeyId",
    flag: "s3-access-key-id",
    env: "QUERYCAST_S3_ACCESS_KEY_ID",
    defaultText: "unset (required with --blob-store s3)",
    description: "Access key id of a key that can read, write, list and delete objects in the bucket.",
  },
  {
    key: "s3SecretAccessKey",
    flag: "s3-secret-access-key",
    env: "QUERYCAST_S3_SECRET_ACCESS_KEY",
    defaultText: "unset (this or --s3-secret-access-key-file is required with --blob-store s3)",
    description: "The access key's secret (prefer the environment variable or the file: flags show up in process listings).",
  },
  {
    key: "s3SecretAccessKeyFile",
    flag: "s3-secret-access-key-file",
    env: "QUERYCAST_S3_SECRET_ACCESS_KEY_FILE",
    defaultText: "unset",
    description: "The path of a file holding the access key's secret, instead of --s3-secret-access-key (e.g. a Docker or Kubernetes secret).",
  },
  {
    key: "logLevel",
    flag: "log-level",
    env: "QUERYCAST_LOG_LEVEL",
    defaultText: "info",
    description: `One of ${LOG_LEVELS.join(", ")}.`,
    validate: (value) => ((LOG_LEVELS as readonly string[]).includes(value) ? null : `must be one of ${LOG_LEVELS.join(", ")}`),
  },
];

const LOOPBACK = /^(localhost|::1|\[::1\]|127(\.\d{1,3}){3})$/i;
export const isLoopbackHost = (host: string): boolean => LOOPBACK.test(host);

function parseFlags(argv: readonly string[], errors: string[]): { flags: Raw; help: boolean } {
  const flags: Raw = {};
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    const match = /^--([a-z0-9-]+)(?:=(.*))?$/.exec(arg);
    const def = match && SETTINGS.find((setting) => setting.flag === match[1]);
    if (!match || !def) {
      errors.push(`Unknown option ${arg}. Run with --help to list the settings.`);
      continue;
    }
    let value = match[2];
    if (value === undefined) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        errors.push(`--${def.flag} needs a value.`);
        continue;
      }
      value = next;
      i++;
    }
    flags[def.key] = value;
  }
  return { flags, help };
}

export function resolveSettings(argv: readonly string[], env: Record<string, string | undefined>): ResolveResult {
  const errors: string[] = [];
  const { flags, help } = parseFlags(argv, errors);
  if (help) return { ok: false, help: true, errors: [] };

  const raw: Raw = {};
  for (const def of SETTINGS) {
    const fromEnv = (name?: string) => (name && env[name] !== undefined && env[name] !== "" ? env[name] : undefined);
    const picked = flags[def.key] ?? fromEnv(def.env) ?? fromEnv(def.fallbackEnv);
    if (picked === undefined) continue;
    const problem = def.validate?.(picked);
    if (problem) {
      const source = flags[def.key] !== undefined ? `--${def.flag}` : fromEnv(def.env) !== undefined ? def.env : (def.fallbackEnv ?? def.env);
      errors.push(`${source} ${problem}.`);
      continue;
    }
    raw[def.key] = picked;
  }
  if (errors.length > 0) return { ok: false, help: false, errors };

  const blobStore = (raw.blobStore as BlobStoreKind | undefined) ?? "local";
  const s3 = {
    s3Endpoint: raw.s3Endpoint ? raw.s3Endpoint.trim().replace(/\/+$/, "") : null,
    s3Bucket: raw.s3Bucket?.trim() || null,
    s3AccessKeyId: raw.s3AccessKeyId?.trim() || null,
    s3SecretAccessKey: raw.s3SecretAccessKey?.trim() || null,
    s3SecretAccessKeyFile: raw.s3SecretAccessKeyFile?.trim() || null,
  };
  const blobStoreProblems = blobStoreSettingsProblems(blobStore, { ...s3, s3Region: raw.s3Region ?? null });
  if (blobStoreProblems.length > 0) return { ok: false, help: false, errors: blobStoreProblems };
  const googleClientId = raw.googleClientId?.trim() || null;
  const googleApiKey = raw.googleApiKey?.trim() || null;
  const googleClientSecret = raw.googleClientSecret?.trim() || null;
  const credentialsKey = raw.credentialsKey?.trim() || null;
  const auth = (raw.auth as AuthMode | undefined) ?? "none";
  const baseUrl = raw.baseUrl ? raw.baseUrl.replace(/\/+$/, "") : null;
  const signIn = {
    passwordSignIn: (raw.passwordSignIn ?? "true").toLowerCase() === "true",
    googleSignIn: (raw.googleSignIn ?? "false").toLowerCase() === "true",
    microsoftClientId: raw.microsoftClientId?.trim() || null,
    microsoftClientSecret: raw.microsoftClientSecret?.trim() || null,
    oidcIssuer: raw.oidcIssuer?.trim() || null,
    oidcClientId: raw.oidcClientId?.trim() || null,
    oidcClientSecret: raw.oidcClientSecret?.trim() || null,
  };
  const allowedEmails = listOf(raw.allowedEmails);
  const allowedDomains = listOf(raw.allowedDomains, true);
  const workspaces = (raw.workspaces as WorkspaceMode | undefined) ?? "shared";
  const embedOrigins = originsOf(raw.embedOrigins);
  const authProblems = accountSettingsProblems({ auth, baseUrl, workspaces, googleClientId, googleClientSecret, allowedEmails, allowedDomains, embedOrigins, ...signIn });
  if (authProblems.length > 0) return { ok: false, help: false, errors: authProblems };
  const settings: Settings = {
    host: raw.host ?? (auth === "none" ? "127.0.0.1" : "0.0.0.0"),
    port: raw.port ? Number(raw.port) : 8080,
    dataDir: raw.dataDir ?? "./querycast-data",
    databaseUrl: raw.databaseUrl ?? null,
    auth,
    baseUrl,
    clientIpHeader: raw.clientIpHeader ?? "x-forwarded-for",
    authSecret: raw.authSecret?.trim() || null,
    ...signIn,
    microsoftTenant: raw.microsoftTenant ?? "common",
    maxSnapshotMb: raw.maxSnapshotMb ? Number(raw.maxSnapshotMb) : 500,
    maxShareLinksPerReport: raw.maxShareLinksPerReport ? Number(raw.maxShareLinksPerReport) : 20,
    maxRefreshMb: raw.maxRefreshMb ? Number(raw.maxRefreshMb) : 50,
    queryMemoryMb: raw.queryMemoryMb ? Number(raw.queryMemoryMb) : 1024,
    queryCacheMb: raw.queryCacheMb ? Number(raw.queryCacheMb) : 5120,
    bigqueryViewLinkPerMin: raw.bigqueryViewLinkPerMin ? Number(raw.bigqueryViewLinkPerMin) : 120,
    bigqueryViewLinkPerHour: raw.bigqueryViewLinkPerHour ? Number(raw.bigqueryViewLinkPerHour) : 600,
    bigqueryBindingPerMin: raw.bigqueryBindingPerMin ? Number(raw.bigqueryBindingPerMin) : 240,
    bigqueryBindingPerHour: raw.bigqueryBindingPerHour ? Number(raw.bigqueryBindingPerHour) : 2000,
    bigqueryBindingMaxInFlight: raw.bigqueryBindingMaxInFlight ? Number(raw.bigqueryBindingMaxInFlight) : 16,
    bigqueryViewLinkMaxInFlight: raw.bigqueryViewLinkMaxInFlight ? Number(raw.bigqueryViewLinkMaxInFlight) : null,
    googleClientId,
    googleApiKey,
    googleClientSecret,
    credentialsKey,
    privateNetworks: (raw.privateNetworks as PrivateNetworkPolicy | undefined) ?? (workspaces === "personal" ? "deny" : "allow"),
    allowedEmails,
    allowedDomains,
    workspaces,
    abuseEmail: raw.abuseEmail ?? null,
    embedOrigins,
    blobStore,
    ...s3,
    s3Region: raw.s3Region ?? "us-east-1",
    logLevel: (raw.logLevel as LogLevel | undefined) ?? "info",
  };

  const warnings: string[] = [];
  if (auth === "none" && !isLoopbackHost(settings.host)) {
    warnings.push(
      `Listening on ${settings.host} with no sign-in: anyone who can reach this address can read and change every report. ` +
        "Set QUERYCAST_AUTH=accounts, or bind to 127.0.0.1.",
    );
  }
  // A credentials key alone is complete: database sources need nothing else.
  const googleConnectPartial = Boolean(googleClientSecret || (credentialsKey && googleClientId));
  if (googleApiKey && !googleClientId) {
    warnings.push(
      "Private Google Sheets need both QUERYCAST_GOOGLE_CLIENT_ID and QUERYCAST_GOOGLE_API_KEY; private sheets will stay hidden until both are set.",
    );
  } else if (googleClientId && !googleApiKey && !googleConnectPartial) {
    warnings.push(
      "Private Google Sheets need both QUERYCAST_GOOGLE_CLIENT_ID and QUERYCAST_GOOGLE_API_KEY; private sheets will stay hidden until both are set.",
    );
  }
  if (googleConnectPartial) {
    const missing = [
      ...(googleClientId ? [] : ["QUERYCAST_GOOGLE_CLIENT_ID"]),
      ...(googleClientSecret ? [] : ["QUERYCAST_GOOGLE_CLIENT_SECRET"]),
      ...(credentialsKey ? [] : ["QUERYCAST_CREDENTIALS_KEY"]),
    ];
    if (missing.length > 0) {
      warnings.push(
        `Server Google connection also needs ${missing.join(" and ")}; it stays off until ${missing.length === 1 ? "it is" : "all are"} set.`,
      );
    } else if (!googleApiKey) {
      warnings.push(
        "Server Google connection is enabled (BigQuery ready), but QUERYCAST_GOOGLE_API_KEY is unset; the private Google Sheets Picker will stay hidden until it is set.",
      );
    }
  }
  return { ok: true, settings, warnings };
}

function isBucketEndpoint(value: string): boolean {
  if (!/^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/i.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

const S3_SETTINGS = [
  { key: "s3Endpoint", env: "QUERYCAST_S3_ENDPOINT", required: true },
  { key: "s3Bucket", env: "QUERYCAST_S3_BUCKET", required: true },
  { key: "s3AccessKeyId", env: "QUERYCAST_S3_ACCESS_KEY_ID", required: true },
  { key: "s3SecretAccessKey", env: "QUERYCAST_S3_SECRET_ACCESS_KEY", required: false },
  { key: "s3SecretAccessKeyFile", env: "QUERYCAST_S3_SECRET_ACCESS_KEY_FILE", required: false },
  { key: "s3Region", env: "QUERYCAST_S3_REGION", required: false },
] as const;

/** Bucket settings with the local store stop startup: files would land on disk instead of the bucket the operator meant. */
function blobStoreSettingsProblems(store: BlobStoreKind, given: Record<(typeof S3_SETTINGS)[number]["key"], string | null>): string[] {
  if (store !== "s3") {
    const stray = S3_SETTINGS.filter((setting) => given[setting.key]).map((setting) => setting.env);
    return stray.length === 0
      ? []
      : [`${stray.join(", ")} ${stray.length === 1 ? "is" : "are"} set, but blobs are stored on local disk: set QUERYCAST_BLOB_STORE=s3 to store them in the bucket, or unset ${stray.length === 1 ? "it" : "them"}.`];
  }
  const problems = S3_SETTINGS.filter((setting) => setting.required && !given[setting.key]).map((setting) => `--blob-store s3 needs ${setting.env}.`);
  if (!given.s3SecretAccessKey && !given.s3SecretAccessKeyFile) {
    problems.push("--blob-store s3 needs the access key's secret: set QUERYCAST_S3_SECRET_ACCESS_KEY or QUERYCAST_S3_SECRET_ACCESS_KEY_FILE.");
  }
  if (given.s3SecretAccessKey && given.s3SecretAccessKeyFile) {
    problems.push("Set either QUERYCAST_S3_SECRET_ACCESS_KEY or QUERYCAST_S3_SECRET_ACCESS_KEY_FILE, not both.");
  }
  return problems;
}

export const serverRefreshConfigured = (settings: Partial<Pick<Settings, "googleClientId" | "googleClientSecret" | "credentialsKey">>): boolean =>
  Boolean(settings.googleClientId && settings.googleClientSecret && settings.credentialsKey);

type AccountSettings = Pick<
  Settings,
  | "auth"
  | "baseUrl"
  | "workspaces"
  | "googleClientId"
  | "googleClientSecret"
  | "allowedEmails"
  | "allowedDomains"
  | "passwordSignIn"
  | "googleSignIn"
  | "microsoftClientId"
  | "microsoftClientSecret"
  | "oidcIssuer"
  | "oidcClientId"
  | "oidcClientSecret"
> &
  Partial<Pick<Settings, "embedOrigins">>;

/** Google, Microsoft and OpenID Connect: sign-in through someone else, where anyone with an account there could arrive. */
export const hasIdentityProvider = (settings: Partial<Pick<Settings, "googleSignIn" | "microsoftClientId" | "oidcIssuer">>): boolean =>
  Boolean(settings.googleSignIn || settings.microsoftClientId || settings.oidcIssuer);

/**
 * Fails closed: with an identity provider and no allow-list, anyone with an account there could sign in. Checked when
 * settings are read and again when the app is built, so neither the binary nor a test can start that way.
 */
export function accountSettingsProblems(settings: AccountSettings): string[] {
  const providerSettings = [
    ...(settings.googleSignIn ? ["QUERYCAST_GOOGLE_SIGN_IN"] : []),
    ...(settings.microsoftClientId ? ["QUERYCAST_MICROSOFT_CLIENT_ID"] : []),
    ...(settings.oidcIssuer ? ["QUERYCAST_OIDC_ISSUER"] : []),
    ...(settings.allowedEmails.length > 0 ? ["QUERYCAST_ALLOWED_EMAILS"] : []),
    ...(settings.allowedDomains.length > 0 ? ["QUERYCAST_ALLOWED_DOMAINS"] : []),
    ...(settings.embedOrigins?.length ? ["QUERYCAST_EMBED_ORIGINS"] : []),
  ];
  if (settings.auth === "none") {
    const problems = providerSettings.length > 0 ? [`${providerSettings.join(", ")} ${providerSettings.length === 1 ? "is" : "are"} set, but sign-in is off: set QUERYCAST_AUTH=accounts.`] : [];
    if (settings.workspaces === "personal") problems.push("--workspaces personal needs --auth accounts: personal workspaces belong to signed-in users.");
    return problems;
  }
  const problems: string[] = [];
  if (!settings.baseUrl) problems.push("--auth accounts needs the server's public URL: set QUERYCAST_BASE_URL.");
  if (settings.googleSignIn && !(settings.googleClientId && settings.googleClientSecret)) {
    problems.push("Google sign-in needs QUERYCAST_GOOGLE_CLIENT_ID and QUERYCAST_GOOGLE_CLIENT_SECRET.");
  }
  if (Boolean(settings.microsoftClientId) !== Boolean(settings.microsoftClientSecret)) {
    problems.push("Microsoft sign-in needs both QUERYCAST_MICROSOFT_CLIENT_ID and QUERYCAST_MICROSOFT_CLIENT_SECRET.");
  }
  if (!settings.oidcIssuer && (settings.oidcClientId || settings.oidcClientSecret)) {
    problems.push("OpenID Connect sign-in needs the issuer: set QUERYCAST_OIDC_ISSUER.");
  }
  if (settings.oidcIssuer && !settings.oidcClientId) problems.push("OpenID Connect sign-in needs a client id: set QUERYCAST_OIDC_CLIENT_ID.");
  if (!settings.passwordSignIn && !hasIdentityProvider(settings)) {
    problems.push("--auth accounts needs a way to sign in: leave password sign-in on, or set up Google, Microsoft or OpenID Connect sign-in.");
  }
  if (hasIdentityProvider(settings) && settings.allowedEmails.length === 0 && settings.allowedDomains.length === 0) {
    problems.push(
      "Google, Microsoft and OpenID Connect sign-in need an allow-list: set QUERYCAST_ALLOWED_EMAILS or QUERYCAST_ALLOWED_DOMAINS (or both), or QUERYCAST_ALLOWED_DOMAINS=* to let any verified email sign in.",
    );
  }
  return problems;
}

export function helpText(): string {
  const lines = [
    "QueryCast server",
    "",
    "Usage: querycast [migrate | backup <dir> | restore <dir> | job gc | user <action> <email> | report takedown|restore <report>] [options]",
    "",
    "Commands:",
    "  migrate",
    "      Apply pending database migrations and exit.",
    "  backup <dir>",
    "      Back up the database (SQLite or Postgres) and stored files to <dir> and exit. Safe while the server runs.",
    "  restore <dir> [--overwrite]",
    "      Restore a backup into the database and blob store these settings name, upgrade it to this version, check every",
    "      row and file arrived, and exit. Refuses a database that already holds data unless --overwrite is given.",
    "  job gc",
    "      Thin report versions older than 30 days to one a day, delete stored files (data snapshots, images) that no",
    "      report or report version uses and that are over 7 days old, then exit. The server also runs this daily in the background.",
    "  user add <email> [--name <name>]",
    "      With --auth accounts: add an account that signs in with a password, and print a link where its owner sets it.",
    "  user reset-password <email>",
    "      Print a link where the account's owner sets a new password. Their sessions end when they do.",
    "  user remove <email>",
    "      Delete an account, however it signs in, and end its sessions. With personal workspaces, its workspace and",
    "      reports go too; otherwise Google Sheets it connected stop refreshing and live sources it",
    "      connected stop working, until someone reconnects them.",
    "  user suspend|unsuspend <email>",
    "      Sign the account out and stop it signing in. With personal workspaces, its reports' links and grants show",
    "      them as removed too; in a shared workspace, use report takedown. Nothing is deleted, and unsuspend undoes it.",
    "  report takedown|restore <report id or share link>",
    "      Make one report's links and grants show it as removed, or undo that. Its owner still sees it.",
    "",
    "Each setting can be given as a flag or an environment variable. Flags win over variables, variables over defaults.",
    "",
  ];
  for (const def of SETTINGS) {
    lines.push(`  --${def.flag} <value>`);
    lines.push(`      ${def.description}`);
    lines.push(`      Variable: ${def.env}${def.fallbackEnv ? ` (or ${def.fallbackEnv})` : ""}`);
    lines.push(`      Default: ${def.defaultText}`);
    lines.push("");
  }
  lines.push("  -h, --help", "      Show this text.");
  return lines.join("\n");
}
