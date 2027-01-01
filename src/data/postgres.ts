/** Imported by the server too: no browser-only code. */
import { databaseLoginLabel, DEFAULT_SSL_MODE, validateDatabaseLogin, type DatabaseLogin, type SslMode } from "./databaseLogin";

export const POSTGRES_PORT = 5432;

export type PostgresConnectionInput = DatabaseLogin & {
  /** PEM. The only authority `verify-full` then trusts, instead of the public ones. */
  caCert?: string;
};
export type PostgresConnectionValidation = { ok: true; connection: PostgresConnectionInput } | { ok: false; error: string };

export function validatePostgresConnection(raw: Partial<Record<keyof PostgresConnectionInput, unknown>>): PostgresConnectionValidation {
  const parsed = validateDatabaseLogin(raw, POSTGRES_PORT);
  const caCert = typeof raw.caCert === "string" ? raw.caCert.trim() : "";
  return parsed.ok && caCert ? { ok: true, connection: { ...parsed.connection, caCert } } : parsed;
}

export const postgresConnectionLabel = (c: Parameters<typeof databaseLoginLabel>[0]) => databaseLoginLabel(c, POSTGRES_PORT);

const URL_SSL_MODES: Readonly<Record<string, SslMode>> = {
  disable: "disable",
  allow: "require",
  prefer: "require",
  require: "require",
  "verify-ca": "verify-full",
  "verify-full": "verify-full",
};

/** A `postgres://user:password@host:port/database?sslmode=…` URL, as most providers show it. */
/** `sslmode`: used when the URL names none, as when an edit keeps the saved one. */
export function parsePostgresUrl(raw: string, sslmode: SslMode = DEFAULT_SSL_MODE): PostgresConnectionValidation {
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
    port: url.port === "" ? POSTGRES_PORT : Number(url.port),
    database: decode(url.pathname.replace(/^\//, "")),
    user: decode(url.username),
    password: decode(url.password),
    sslmode: sslParam === null ? sslmode : URL_SSL_MODES[sslParam],
  });
}

/** Postgres truncates identifiers at 63 bytes; a longer name can't be a table. */
export function isPostgresIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && new TextEncoder().encode(value).length <= 63 && !value.includes("\0");
}
