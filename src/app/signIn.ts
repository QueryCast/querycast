import { signInErrorMessage } from "./authClient";
import type { ServerConfig } from "./serverConfig";

export type MeLimits = {
  reports: number;
  maxReports: number | null;
  storageUsedBytes: number;
  storageBytes: number | null;
  upgradeUrl?: string;
  manageUrl?: string;
};

export type SignInState =
  | { kind: "ok"; library: boolean; email: string | null; limits?: MeLimits | null }
  | { kind: "signin"; error?: string }
  | { kind: "not-allowed"; email: string | null };

/** Reads and removes the `?error=` Better Auth adds when a provider sign-in fails. */
export function takeSignInError(search: string, rewrite: (search: string) => void): string | undefined {
  const params = new URLSearchParams(search);
  if (!params.has("error")) return undefined;
  const error = signInErrorMessage(params.get("error"));
  params.delete("error");
  params.delete("error_description");
  const rest = params.toString();
  rewrite(rest ? `?${rest}` : "");
  return error;
}

export async function checkSignIn(deps: {
  auth: ServerConfig["auth"] | null;
  search: string;
  me: () => Promise<Response>;
  rewrite: (search: string) => void;
}): Promise<SignInState> {
  if (deps.auth !== "accounts") return { kind: "ok", library: true, email: null };
  const error = takeSignInError(deps.search, deps.rewrite);
  const res = await deps.me();
  const body = (await res.json().catch(() => null)) as { library?: unknown; email?: unknown; suspended?: unknown; limits?: unknown } | null;
  const email = typeof body?.email === "string" ? body.email : null;
  const limits = body?.limits && typeof body.limits === "object" ? (body.limits as MeLimits) : null;
  if (res.ok) return { kind: "ok", library: body?.library !== false, email, ...(limits && { limits }) };
  if (res.status === 403 && body?.suspended === true) return { kind: "signin", error: signInErrorMessage("account_suspended") };
  if (res.status === 403) return { kind: "not-allowed", email };
  if (res.status === 401) return error ? { kind: "signin", error } : { kind: "signin" };
  throw new Error(`Checking sign-in failed (${res.status})`);
}
