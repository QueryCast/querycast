/** Imported by the server too: no browser-only code. */

export type SnowflakeConnectionInput = {
  /** `organization-account`, or an account locator with its region: `xy12345.eu-west-1.aws`. */
  account: string;
  user: string;
  /** An unencrypted PKCS#8 PEM, once the server has read it. */
  privateKey: string;
  warehouse: string;
  /** Blank: the user's default role. */
  role: string;
  /** Blank: the picker lists every database the role can see. */
  database: string;
};

export type SnowflakeConnectionValidation = { ok: true; connection: SnowflakeConnectionInput } | { ok: false; error: string };

const MAX_PART = 255;
const MAX_KEY = 20_000;
const HOST_SUFFIX = ".snowflakecomputing.com";
const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?";
/** The account becomes part of the host name the server connects to, so nothing else may get through. */
const ACCOUNT_RE = new RegExp(`^${LABEL}(?:\\.${LABEL}){0,3}$`);

export function validateSnowflakeConnection(raw: Partial<Record<keyof SnowflakeConnectionInput, unknown>>): SnowflakeConnectionValidation {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  // People paste the whole address.
  const account = text(raw.account).replace(/^https:\/\//i, "").replace(/\/.*$/, "").replace(/\.snowflakecomputing\.com$/i, "");
  const user = text(raw.user);
  const privateKey = text(raw.privateKey);
  const warehouse = text(raw.warehouse);
  const role = text(raw.role);
  const database = text(raw.database);

  if (!account) return { ok: false, error: "Enter the account identifier." };
  if (!ACCOUNT_RE.test(account)) return { ok: false, error: "That isn't an account identifier. It looks like myorg-account123." };
  if (!user) return { ok: false, error: "Enter the user name." };
  if (!privateKey) return { ok: false, error: "Paste the user's private key." };
  if (privateKey.length > MAX_KEY) return { ok: false, error: "That private key is too long." };
  if (!warehouse) return { ok: false, error: "Enter the warehouse that runs the queries." };
  if ([user, warehouse, role, database].some((part) => part.length > MAX_PART || /\p{Cc}/u.test(part))) {
    return { ok: false, error: "The user, warehouse, role and database must each be shorter than 256 characters, on one line." };
  }
  return { ok: true, connection: { account, user, privateKey, warehouse, role, database } };
}

/** Host names can't hold underscores; Snowflake takes a hyphen for each. */
export const snowflakeHost = (account: string) => `${account.replaceAll("_", "-").toLowerCase()}${HOST_SUFFIX}`;

/** A name as Snowflake stores it: upper case, unless it is quoted or couldn't be written without quotes. */
export function snowflakeName(typed: string): string {
  if (/^"(?:[^"]|"")+"$/.test(typed)) return typed.slice(1, -1).replaceAll('""', '"');
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(typed) ? typed.toUpperCase() : typed;
}

/** What the connection list shows. Never the key. */
export const snowflakeConnectionLabel = ({ account, user, database }: Pick<SnowflakeConnectionInput, "account" | "user" | "database">) =>
  `${user}@${account}${database && `/${database}`}`;
