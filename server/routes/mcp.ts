/**
 * `/mcp`: where AI tools connect. Every request brings its own token, one made in QueryCast or one from signing in, and
 * is let in as the person behind it by the same admission as their browser. A session cookie never opens it, and on a
 * server without sign-in neither does being able to reach it.
 */
import { createMcpHandler } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { workspaceOf, type Principal } from "../access";
import { createAiReports, type AiCaller } from "../ai/reports";
import { identityOfConsent, identityOfToken, isAccessToken, type ToolIdentity } from "../ai/connections";
import { aiToolServer } from "../ai/tools";
import type { AppBindings, AppDeps } from "../app";
import { createAdmission, MCP_PATH, MCP_SCOPE, oauthOffered } from "../auth";
import { SERVER_CREDENTIAL_OWNER } from "../google/credentials";
import { createQueryRequestLimiter, type QueryRequestLimits } from "../live/requestLimit";
import type { LiveService } from "../live/service";
import { createReportWrites } from "../reports/writes";

/** One person, across all their tools. A call may run a whole page of charts. */
const LIMITS: QueryRequestLimits = { capacity: 60, refillPerSecond: 1, maxInFlight: 4 };

const problem = (code: number, message: string) => ({ jsonrpc: "2.0", id: null, error: { code, message } });
const bearerOf = (c: Context) => /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];

export function mcpRoutes(deps: AppDeps, live: LiveService | null, bodySizeLimit: MiddlewareHandler): Hono<AppBindings> {
  const app = new Hono<AppBindings>();
  if (!live) return app;
  const { db, settings, log } = deps;
  const now = deps.now ?? (() => new Date());
  const reports = createAiReports(deps, { live, writes: createReportWrites(deps) });
  const admit = createAdmission(deps);
  const limiter = createQueryRequestLimiter(LIMITS, () => now().getTime());

  const handler = createMcpHandler(({ authInfo }) => aiToolServer({ reports, limiter, log }, authInfo!.extra!.caller as AiCaller), {
    onerror: (error) => log.debug(`/mcp: ${error.message}`),
  });

  async function personOf(owner: string): Promise<Principal | null> {
    if (settings.auth !== "accounts") return owner === SERVER_CREDENTIAL_OWNER ? { kind: "implicit" } : null;
    const user = await db.selectFrom("users").select(["id", "email", "email_verified"]).where("id", "=", owner).executeTakeFirst();
    if (!user) return null;
    const admission = await admit({ userId: user.id, email: user.email, verified: Boolean(user.email_verified) });
    return admission.kind === "admitted" ? admission.principal : null;
  }

  async function serve(request: Request, identity: ToolIdentity | null, refuse: () => Response): Promise<Response> {
    const principal = identity && (await personOf(identity.owner));
    if (!identity || !principal) return refuse();
    const caller: AiCaller = {
      principal,
      workspaceId: workspaceOf(principal, settings.workspaces),
      owner: identity.owner,
      tool: identity.tool,
      origin: new URL(settings.baseUrl ?? request.url).origin,
      signal: request.signal,
    };
    return handler.fetch(request, { authInfo: { token: "", clientId: identity.tool, scopes: [MCP_SCOPE], extra: { caller } } });
  }

  // Says where to sign in, which is how an AI tool starts.
  const resource = settings.baseUrl ? `${settings.baseUrl}${MCP_PATH}` : null;
  const challenge = (error?: string) => {
    const details = [
      ...(error ? [`error="${error}"`] : []),
      ...(oauthOffered(settings) ? [`resource_metadata="${new URL(settings.baseUrl!).origin}/.well-known/oauth-protected-resource${new URL(resource!).pathname}"`, `scope="${MCP_SCOPE}"`] : []),
    ];
    return Response.json(problem(-32001, "Connect with a QueryCast access token, or by signing in."), {
      status: 401,
      headers: { "www-authenticate": `Bearer${details.length > 0 ? ` ${details.join(", ")}` : ""}` },
    });
  };
  const signedIn =
    deps.auth && oauthOffered(settings)
      ? requireMcpAuth(
          // Its type names an option our own settings give a different shape; the handler doesn't read it.
          deps.auth as unknown as Parameters<typeof requireMcpAuth>[0],
          async (request, claims) => {
            const clientId = claims.azp ?? claims.client_id;
            const identity = typeof claims.sub === "string" && typeof clientId === "string" ? await identityOfConsent(db, claims.sub, clientId, now()) : null;
            return serve(request, identity, () => challenge("invalid_token"));
          },
          { resource: resource!, requiredScopes: [MCP_SCOPE] },
        )
      : null;

  app.use(MCP_PATH, bodySizeLimit);
  app.all(MCP_PATH, async (c) => {
    c.header("cache-control", "no-store");
    const token = bearerOf(c);
    if (token !== undefined && isAccessToken(token)) return serve(c.req.raw, await identityOfToken(db, token, now()), () => challenge("invalid_token"));
    return token !== undefined && signedIn ? signedIn(c.req.raw) : challenge(token === undefined ? undefined : "invalid_token");
  });
  return app;
}
