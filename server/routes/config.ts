import { Hono } from "hono";
import type { AppDeps } from "../app";
import { signInMethods } from "../auth";
import type { LiveConnector } from "../live/connector";
import { googleConnectEnabled } from "./google";

/** `server: true` is how the app tells a server from a static host, where this path answers with HTML or a 404. */
export type ServerGoogleConfig = {
  clientId: string;
  /** The Google Picker for private Sheets needs it. */
  apiKey?: string;
};

export type ServerConfig = {
  server: true;
  auth: "none" | "accounts";
  maxSnapshotMb: number;
  google?: ServerGoogleConfig;
  /** Only the flag: the client secret and credentials key never leave the server. */
  googleConnect?: true;
  /** The live connectors this server is set up for, by id. */
  liveConnectors: string[];
  /** With `accounts`: which sign-in buttons to show. The allow-lists stay on the server. */
  signIn?: { password: boolean; google: boolean; microsoft: boolean; oidc: boolean; workspaces: "shared" | "personal" };
};

export function configRoutes(deps: AppDeps, connectors: readonly LiveConnector[]): Hono {
  const { settings } = deps;
  const app = new Hono();
  app.get("/api/config", (c) => {
    const body: ServerConfig = { server: true, auth: settings.auth, maxSnapshotMb: settings.maxSnapshotMb, liveConnectors: connectors.map((c) => c.id) };
    const connectEnabled = googleConnectEnabled(deps);
    if (settings.googleClientId && (settings.googleApiKey || connectEnabled)) {
      body.google = {
        clientId: settings.googleClientId,
        ...(settings.googleApiKey ? { apiKey: settings.googleApiKey } : {}),
      };
    }
    if (connectEnabled) body.googleConnect = true;
    if (settings.auth === "accounts") body.signIn = { ...signInMethods(settings), workspaces: settings.workspaces ?? "shared" };
    return c.json(body);
  });
  return app;
}
