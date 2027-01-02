/** What a database that signs people in with a user name and password asks for. Imported by the server too: no browser-only code. */

/** `require` encrypts without checking the certificate, like libpq's; `verify-full` checks it and the host name. */
export const SSL_MODES = ["verify-full", "require", "disable"] as const;
export type SslMode = (typeof SSL_MODES)[number];
/** For a new connection whose URL or form doesn't say. */
export const DEFAULT_SSL_MODE: SslMode = "verify-full";

export const SSL_MODE_LABELS: Readonly<Record<SslMode, string>> = {
  "verify-full": "Verify certificate",
  require: "Encrypt only",
  disable: "Disable",
};

export type DatabaseLogin = {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  sslmode: SslMode;
};

export type DatabaseLoginValidation = { ok: true; connection: DatabaseLogin } | { ok: false; error: string };

const MAX_PART = 255;
/** A host name or IPv4 address, or a bracket-free IPv6 address. */
const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.?|[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*)$/;

const isSslMode = (value: unknown): value is SslMode => (SSL_MODES as readonly unknown[]).includes(value);

export function validateDatabaseLogin(raw: Partial<Record<keyof DatabaseLogin, unknown>>, defaultPort: number): DatabaseLoginValidation {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const host = text(raw.host).replace(/^\[(.*)\]$/, "$1");
  const database = text(raw.database);
  const user = text(raw.user);
  const password = typeof raw.password === "string" ? raw.password : "";
  const port = typeof raw.port === "string" && raw.port.trim() !== "" ? Number(raw.port) : (raw.port ?? defaultPort);
  const sslmode = raw.sslmode ?? DEFAULT_SSL_MODE;

  if (!host) return { ok: false, error: "Enter the server's host name." };
  if (host.length > MAX_PART || !HOST_RE.test(host)) return { ok: false, error: "That isn't a host name or IP address." };
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) return { ok: false, error: "Port must be a number from 1 to 65535." };
  if (!database) return { ok: false, error: "Enter the database name." };
  if (!user) return { ok: false, error: "Enter the user name." };
  if ([database, user, password].some((part) => part.length > MAX_PART || part.includes("\0"))) {
    return { ok: false, error: "The database, user and password must each be shorter than 256 characters." };
  }
  if (!isSslMode(sslmode)) return { ok: false, error: `SSL must be one of ${SSL_MODES.join(", ")}.` };
  return { ok: true, connection: { host, port, database, user, password, sslmode } };
}

/** What the connection list shows. Never the password. */
export function databaseLoginLabel(c: Pick<DatabaseLogin, "host" | "port" | "database" | "user">, defaultPort: number): string {
  const host = c.host.includes(":") ? `[${c.host}]` : c.host;
  return `${c.user}@${host}${c.port === defaultPort ? "" : `:${c.port}`}/${c.database}`;
}
