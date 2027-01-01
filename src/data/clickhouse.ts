/** Imported by the server too: no browser-only code. */

/** `url`: `http(s)://host[:port][/path]`, never with a user, password or query in it. */
export type ClickHouseConnectionInput = { url: string; database: string; user: string; password: string };

export type ClickHouseConnectionValidation = { ok: true; connection: ClickHouseConnectionInput } | { ok: false; error: string };

const MAX_PART = 255;
const MAX_URL = 1000;

const fail = (error: string) => ({ ok: false, error }) as const;

/** The password and the results cross the network as plain text. Only an address that says http does: no scheme means https. */
export const isUnencryptedUrl = (url: string): boolean => /^\s*http:/i.test(url);

export function validateClickHouseConnection(raw: Partial<Record<keyof ClickHouseConnectionInput, unknown>>): ClickHouseConnectionValidation {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const address = text(raw.url);
  const database = text(raw.database);
  const user = text(raw.user);
  const password = typeof raw.password === "string" ? raw.password : "";

  if (!address) return fail("Enter the server's URL.");
  if (address.length > MAX_URL) return fail("That URL is too long.");
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `https://${address}`);
  } catch {
    return fail("That isn't a URL. It looks like https://your-server:8443.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return fail("The URL starts with https:// or http://. QueryCast uses ClickHouse's HTTP interface.");
  if (url.username || url.password) return fail("Enter the user and password in their own fields, not in the URL.");
  if (url.search || url.hash) return fail("Leave out everything from the ? or # in the URL.");
  if (!database) return fail("Enter the database name.");
  if (!user) return fail("Enter the user name.");
  if (user.includes(":")) return fail("A user name with a colon can't sign in over HTTP.");
  if ([database, user, password].some((part) => part.length > MAX_PART || part.includes("\0"))) {
    return fail("The database, user and password must each be shorter than 256 characters.");
  }
  return { ok: true, connection: { url: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, database, user, password } };
}

/** What the connection list shows. Never the password. */
export function clickHouseConnectionLabel({ url, database, user }: Omit<ClickHouseConnectionInput, "password">): string {
  return `${user}@${url.replace(/^https?:\/\//, "")}/${database}`;
}
