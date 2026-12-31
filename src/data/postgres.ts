/** Imported by the server too: no browser-only code. */

/** `require` encrypts without checking the certificate, like libpq's; `verify-full` checks it and the host name. */
export const POSTGRES_SSL_MODES = ["verify-full", "require", "disable"] as const;
export type PostgresSslMode = (typeof POSTGRES_SSL_MODES)[number];
/** For a new connection whose URL or form doesn't say. */
export const DEFAULT_POSTGRES_SSL_MODE: PostgresSslMode = "verify-full";

export const POSTGRES_SSL_MODE_LABELS: Readonly<Record<PostgresSslMode, string>> = {
  "verify-full": "Verify certificate",
  require: "Encrypt only",
  disable: "Disable",
};

export type PostgresConnectionInput = {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  sslmode: PostgresSslMode;
  /** PEM. The only authority `verify-full` then trusts, instead of the public ones. */
  caCert?: string;
};

export type PostgresConnectionValidation = { ok: true; connection: PostgresConnectionInput } | { ok: false; error: string };

const MAX_PART = 255;
/** A host name or IPv4 address, or a bracket-free IPv6 address. */
const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.?|[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*)$/;

const isSslMode = (value: unknown): value is PostgresSslMode => (POSTGRES_SSL_MODES as readonly unknown[]).includes(value);

export function validatePostgresConnection(raw: Partial<Record<keyof PostgresConnectionInput, unknown>>): PostgresConnectionValidation {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const host = text(raw.host).replace(/^\[(.*)\]$/, "$1");
  const database = text(raw.database);
  const user = text(raw.user);
  const password = typeof raw.password === "string" ? raw.password : "";
  const port = typeof raw.port === "string" && raw.port.trim() !== "" ? Number(raw.port) : (raw.port ?? 5432);
  const sslmode = raw.sslmode ?? DEFAULT_POSTGRES_SSL_MODE;

  if (!host) return { ok: false, error: "Enter the server's host name." };
  if (host.length > MAX_PART || !HOST_RE.test(host)) return { ok: false, error: "That isn't a host name or IP address." };
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) return { ok: false, error: "Port must be a number from 1 to 65535." };
  if (!database) return { ok: false, error: "Enter the database name." };
  if (!user) return { ok: false, error: "Enter the user name." };
  if ([database, user, password].some((part) => part.length > MAX_PART || part.includes("\0"))) {
    return { ok: false, error: "The database, user and password must each be shorter than 256 characters." };
  }
  if (!isSslMode(sslmode)) return { ok: false, error: `SSL must be one of ${POSTGRES_SSL_MODES.join(", ")}.` };
  const caCert = text(raw.caCert);
  return { ok: true, connection: { host, port, database, user, password, sslmode, ...(caCert && { caCert }) } };
}

const URL_SSL_MODES: Readonly<Record<string, PostgresSslMode>> = {
  disable: "disable",
  allow: "require",
  prefer: "require",
  require: "require",
  "verify-ca": "verify-full",
  "verify-full": "verify-full",
};

/** A `postgres://user:password@host:port/database?sslmode=…` URL, as most providers show it. */
/** `sslmode`: used when the URL names none, as when an edit keeps the saved one. */
export function parsePostgresUrl(raw: string, sslmode: PostgresSslMode = DEFAULT_POSTGRES_SSL_MODE): PostgresConnectionValidation {
  const value = raw.trim();
  if (!/^postgres(?:ql)?:\/\//i.test(value)) return { ok: false, error: "A connection URL starts with postgres:// or postgresql://." };
  let url: URL;
  try {
    // The URL parser only fills in host and credentials for schemes it knows, so read it as http.
    url = new URL(value.replace(/^postgres(?:ql)?:/i, "http:"));
  } catch {
    return { ok: false, error: "That connection URL couldn't be read." };
  }
  const sslParam = url.searchParams.get("sslmode");
  if (sslParam !== null && !Object.hasOwn(URL_SSL_MODES, sslParam)) return { ok: false, error: `Unknown sslmode "${sslParam}".` };
  const decode = (part: string) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  };
  return validatePostgresConnection({
    host: url.hostname,
    port: url.port === "" ? 5432 : Number(url.port),
    database: decode(url.pathname.replace(/^\//, "")),
    user: decode(url.username),
    password: decode(url.password),
    sslmode: sslParam === null ? sslmode : URL_SSL_MODES[sslParam],
  });
}

/** What the connection list shows. Never the password. */
export function postgresConnectionLabel(c: Pick<PostgresConnectionInput, "host" | "port" | "database" | "user">): string {
  const host = c.host.includes(":") ? `[${c.host}]` : c.host;
  return `${c.user}@${host}${c.port === 5432 ? "" : `:${c.port}`}/${c.database}`;
}

/** Postgres truncates identifiers at 63 bytes; a longer name can't be a table. */
export function isPostgresIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && new TextEncoder().encode(value).length <= 63 && !value.includes("\0");
}
