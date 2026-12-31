export type ServerGoogleConfig = {
  clientId: string;
  apiKey?: string;
};

/** With `accounts`: the ways to sign in this server offers. */
export type ServerSignIn = {
  password: boolean;
  google: boolean;
  microsoft: boolean;
  oidc: boolean;
  workspaces: "shared" | "personal";
};

export type ServerConfig = {
  server: true;
  auth: "none" | "accounts";
  maxSnapshotMb: number | null;
  google?: ServerGoogleConfig;
  googleConnect?: true;
  /** The kinds of live source this server is set up for. */
  liveConnectors: string[];
  signIn?: ServerSignIn;
};

export type Fetcher = (url: string) => Promise<Response>;

function readGoogle(raw: unknown): ServerGoogleConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as { clientId?: unknown; apiKey?: unknown };
  if (typeof candidate.clientId !== "string") return undefined;
  const clientId = candidate.clientId.trim();
  if (!clientId) return undefined;
  const apiKey = typeof candidate.apiKey === "string" ? candidate.apiKey.trim() : "";
  return apiKey ? { clientId, apiKey } : { clientId };
}

function readSignIn(raw: unknown): ServerSignIn {
  const given = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof ServerSignIn, unknown>>;
  return {
    password: given.password === true,
    google: given.google === true,
    microsoft: given.microsoft === true,
    oidc: given.oidc === true,
    workspaces: given.workspaces === "personal" ? "personal" : "shared",
  };
}

export async function detectServer(fetcher: Fetcher = (url) => fetch(url)): Promise<ServerConfig> {
  const res = await fetcher("/api/config");
  const body = (await res.json().catch(() => null)) as Partial<ServerConfig> | null;
  if (!res.ok || body?.server !== true) throw new Error("This page isn't served by a QueryCast server.");
  const limit = body.maxSnapshotMb;
  const google = readGoogle(body.google);
  const base = {
    server: true as const,
    auth: body.auth === "accounts" ? body.auth : ("none" as const),
    liveConnectors: Array.isArray(body.liveConnectors) ? body.liveConnectors.filter((id) => typeof id === "string") : [],
    maxSnapshotMb: typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : null,
  };
  const signIn = base.auth === "accounts" ? readSignIn(body.signIn) : undefined;
  const googleConnect = google && body.googleConnect === true;
  return {
    ...base,
    ...(google ? { google } : {}),
    ...(googleConnect ? { googleConnect: true as const } : {}),
    ...(signIn ? { signIn } : {}),
  };
}
