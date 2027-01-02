import { callServer, serverFailure } from "./liveBindings";
import type { BindingStatusDeps } from "./sheetBindings";

type Deps = Pick<BindingStatusDeps, "fetch">;

/** An AI tool someone connected by signing in, or an access token they made for one. */
export type AiConnection = { id: string; kind: "sign-in" | "token"; name: string; createdAt: string; lastUsedAt: string | null; expiresAt: string | null };

/** `signIn`: whether tools can connect by signing in, or need an access token. */
export type AiConnections = { address: string; signIn: boolean; connections: AiConnection[] };

export type TokenDays = 30 | 90 | 365;

const PATH = "/api/ai-connections";
const failed = (res: Parameters<typeof serverFailure>[0]) => new Error(serverFailure(res).error);

export async function loadAiConnections(deps: Deps): Promise<AiConnections> {
  const res = await callServer(deps, "GET", PATH);
  if (res?.status !== 200) throw failed(res);
  return res.json as AiConnections;
}

export async function createAccessToken(deps: Deps, name: string, days: TokenDays): Promise<{ connection: AiConnection; token: string }> {
  const res = await callServer(deps, "POST", PATH, { name, days });
  if (res?.status !== 201) throw failed(res);
  return res.json as { connection: AiConnection; token: string };
}

export async function removeAiConnection(deps: Deps, id: string): Promise<void> {
  const res = await callServer(deps, "DELETE", `${PATH}/${encodeURIComponent(id)}`);
  if (res?.status !== 204) throw failed(res);
}

/** An AI tool asking to connect, from the signed address its sign-in opened. */
export type ConnectRequest = { clientId: string; returnsTo: string; query: string };

export function readConnectRequest(search: string): ConnectRequest | null {
  const params = new URLSearchParams(search);
  const [clientId, redirect] = [params.get("client_id"), params.get("redirect_uri")];
  if (!clientId || !redirect || !params.has("sig")) return null;
  try {
    const url = new URL(redirect);
    return { clientId, returnsTo: url.host || url.protocol.replace(":", ""), query: search.replace(/^\?/, "") };
  } catch {
    return null;
  }
}

/** The tool chose this name itself. */
export async function askingTool(deps: Deps, { clientId }: ConnectRequest): Promise<string> {
  const res = await callServer(deps, "GET", `/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`);
  if (!res) throw failed(res);
  const name = res.json?.client_name;
  return typeof name === "string" && name.trim() ? name.trim().slice(0, 60) : "An AI tool";
}

/** Resolves to where the tool takes over again. */
export async function answerConnectRequest(deps: Deps, { query }: ConnectRequest, accept: boolean): Promise<string> {
  const res = await callServer(deps, "POST", "/api/auth/oauth2/consent", { accept, oauth_query: query });
  if (!res) throw failed(res);
  if (res.status !== 200 || typeof res.json?.url !== "string") throw new Error("This request has expired. Start connecting again in your AI tool.");
  return res.json.url;
}
