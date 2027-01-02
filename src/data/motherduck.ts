/** Imported by the server too: no browser-only code. */

/** `name`: what the owner calls the connection, as a token says nothing about its account. */
export type MotherduckConnectionInput = { name: string; host: string; token: string };

export type MotherduckConnectionValidation = { ok: true; connection: MotherduckConnectionInput } | { ok: false; error: string };

export const DEFAULT_MOTHERDUCK_NAME = "MotherDuck";

/** MotherDuck's PostgreSQL endpoint in one region. The token is never sent to any other host. */
const HOST_RE = /^pg\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.motherduck\.com$/;
const TOKEN_RE = /^[\x21-\x7e]{1,4096}$/;

export function validateMotherduckConnection(raw: Partial<Record<keyof MotherduckConnectionInput, unknown>>): MotherduckConnectionValidation {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const name = text(raw.name) || DEFAULT_MOTHERDUCK_NAME;
  const host = text(raw.host).toLowerCase();
  const token = text(raw.token);
  if (name.length > 80) return { ok: false, error: "The name must be 80 characters or shorter." };
  if (!host) return { ok: false, error: "Enter your MotherDuck Postgres host." };
  if (!HOST_RE.test(host)) return { ok: false, error: "That isn't a MotherDuck Postgres host. It looks like pg.us-east-1-aws.motherduck.com." };
  if (!token) return { ok: false, error: "Enter an access token." };
  if (!TOKEN_RE.test(token)) return { ok: false, error: "That isn't a MotherDuck access token." };
  return { ok: true, connection: { name, host, token } };
}
