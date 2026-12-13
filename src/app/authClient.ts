// Signing in, out and setting a password, through the server's Better Auth routes. The session is an HttpOnly cookie
// the browser sends by itself; nothing here stores a token.

export type SignInProvider = "google" | "microsoft" | "oidc";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const post = (fetch: Fetch, path: string, body: unknown) =>
  fetch(`/api/auth/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const TOO_MANY = "Too many attempts. Wait a minute, then try again.";
const SUSPENDED = "This account is suspended. Contact whoever runs this server.";

/** `null` when signed in; otherwise what to tell the person. */
export async function signInWithPassword(email: string, password: string, fetch: Fetch = globalThis.fetch.bind(globalThis)): Promise<string | null> {
  const res = await post(fetch, "sign-in/email", { email: email.trim(), password });
  if (res.ok) return null;
  if (res.status === 429) return TOO_MANY;
  if (res.status === 401 || res.status === 400) return "That email and password don't match an account here.";
  const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
  if (body?.code === "account_suspended") return SUSPENDED;
  throw new Error(`Signing in failed (${res.status})`);
}

/** Leaves for the provider, which sends the browser back to `returnTo` once signed in. */
export async function signInWithProvider(provider: SignInProvider, returnTo: string, fetch: Fetch = globalThis.fetch.bind(globalThis)): Promise<void> {
  const res = await post(fetch, "sign-in/social", { provider, callbackURL: returnTo, errorCallbackURL: returnTo });
  const body = (await res.json().catch(() => null)) as { url?: unknown } | null;
  if (!res.ok || typeof body?.url !== "string") throw new Error(`Starting sign-in failed (${res.status})`);
  window.location.assign(body.url);
}

export async function signOut(fetch: Fetch = globalThis.fetch.bind(globalThis)): Promise<void> {
  const res = await post(fetch, "sign-out", {});
  if (!res.ok) throw new Error(`Signing out failed (${res.status})`);
  window.location.assign("/");
}

/** `null` once set; otherwise what to tell the person. */
export async function setPassword(token: string, password: string, fetch: Fetch = globalThis.fetch.bind(globalThis)): Promise<string | null> {
  const res = await post(fetch, "reset-password", { token, newPassword: password });
  if (res.ok) return null;
  if (res.status === 429) return TOO_MANY;
  const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
  if (body?.code === "PASSWORD_TOO_SHORT") return "Use at least 8 characters.";
  if (body?.code === "PASSWORD_TOO_LONG") return "Use at most 128 characters.";
  if (res.status === 400) return "This link has been used or has expired. Ask whoever runs this server for a new one.";
  throw new Error(`Setting the password failed (${res.status})`);
}

/** Better Auth sends the browser back with `?error=<code>` when a provider sign-in doesn't finish. */
export function signInErrorMessage(code: string | null): string | undefined {
  if (!code) return undefined;
  switch (code) {
    case "account_not_linked":
      return "That email already has an account here that signs in another way. Sign in the way you did before.";
    case "unable_to_create_user":
      return "Couldn't make an account with that sign-in. Your provider may not have verified your email address.";
    case "access_denied":
      return "Sign-in was cancelled.";
    case "account_suspended":
      return SUSPENDED;
    default:
      return "Sign-in didn't finish. Try again.";
  }
}
