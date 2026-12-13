/** Runs under Bun (server tests) and Node (Playwright), so it uses only `jose` and `node:` modules. */

import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from "jose";

export type IssuerFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type TokenClaims = {
  email?: string;
  /** Defaults to `true`; `null` leaves the claim out. */
  email_verified?: boolean | string | null;
  /** Defaults to a stable id derived from the email. */
  sub?: string;
  [claim: string]: unknown;
};

export type TokenOptions = {
  /** Negative for a token that has already expired. */
  expiresInSeconds?: number;
  /** `stranger`: signed by a key that is not in the JWKS (same `kid`), as a forged token would be. */
  signWith?: "issuer" | "stranger";
  audience?: string;
  issuer?: string;
};

export type FakeIssuer = {
  url: string;
  clientId: string;
  fetch: IssuerFetch;
  token(claims: TokenClaims, options?: TokenOptions): Promise<string>;
  /** `url` must already name that port. */
  listen(port: number): Promise<void>;
  close(): Promise<void>;
};

type Key = { kid: string; privateKey: CryptoKey; publicJwk: Record<string, unknown> };

async function newKey(kid = `k${randomBytes(6).toString("hex")}`): Promise<Key> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  return { kid, privateKey, publicJwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" } };
}

const subjectFor = (email: string) => `sub_${createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 20)}`;
const base64url = (bytes: Buffer) => bytes.toString("base64url");

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET, POST, OPTIONS" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...CORS } });
const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

type PendingCode = { email: string; verified: boolean; clientId: string; redirectUri: string; challenge: string | null; nonce: string | null };

export async function createFakeIssuer(options: { url?: string; clientId?: string } = {}): Promise<FakeIssuer> {
  const url = (options.url ?? "https://issuer.test").replace(/\/+$/, "");
  const clientId = options.clientId ?? "querycast-test";
  const key = await newKey();
  const codes = new Map<string, PendingCode>();
  let server: Server | null = null;

  async function token(claims: TokenClaims, opts: TokenOptions = {}): Promise<string> {
    const signer = opts.signWith === "stranger" ? await newKey(key.kid) : key;
    const now = Math.floor(Date.now() / 1000);
    const { sub, email_verified, ...rest } = claims;
    const payload = email_verified === null ? rest : { ...rest, email_verified: email_verified ?? true };
    return new SignJWT(payload)
      .setProtectedHeader({ alg: "RS256", kid: signer.kid, typ: "JWT" })
      .setIssuer(opts.issuer ?? url)
      .setAudience(opts.audience ?? clientId)
      .setSubject(sub ?? subjectFor(claims.email ?? "anonymous"))
      .setIssuedAt(now)
      .setExpirationTime(now + (opts.expiresInSeconds ?? 3600))
      .sign(signer.privateKey);
  }

  const signInPage = (params: URLSearchParams) => `<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><title>Fake issuer</title></head>
<body>
  <h1>Fake issuer sign-in</h1>
  <form method="post" action="${url}/authorize">
    ${[...params].map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`).join("\n    ")}
    <label>Email <input name="email" type="email" required></label>
    <label><input name="email_verified" type="checkbox" value="true" checked> Email is verified</label>
    <button type="submit">Continue</button>
  </form>
</body></html>`;

  async function handle(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (pathname === "/.well-known/openid-configuration") {
      return json({
        issuer: url,
        authorization_endpoint: `${url}/authorize`,
        token_endpoint: `${url}/token`,
        jwks_uri: `${url}/jwks`,
        end_session_endpoint: `${url}/logout`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        scopes_supported: ["openid", "email", "profile"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (pathname === "/jwks") return json({ keys: [key.publicJwk] });
    if (pathname === "/authorize" && request.method === "GET") {
      if (searchParams.get("client_id") !== clientId || !searchParams.get("redirect_uri")) return new Response("Unknown client", { status: 400 });
      return new Response(signInPage(searchParams), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (pathname === "/authorize" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      const redirectUri = form.get("redirect_uri") ?? "";
      const code = randomBytes(16).toString("hex");
      codes.set(code, {
        email: form.get("email") ?? "",
        verified: form.get("email_verified") === "true",
        clientId: form.get("client_id") ?? "",
        redirectUri,
        challenge: form.get("code_challenge"),
        nonce: form.get("nonce"),
      });
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      if (form.get("state")) back.searchParams.set("state", form.get("state")!);
      return new Response(null, { status: 302, headers: { location: back.toString() } });
    }
    if (pathname === "/token" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      const pending = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      const challengeOk = !pending?.challenge || base64url(createHash("sha256").update(verifier).digest()) === pending.challenge;
      if (!pending || pending.clientId !== form.get("client_id") || pending.redirectUri !== form.get("redirect_uri") || !challengeOk) {
        return json({ error: "invalid_grant" }, 400);
      }
      const idToken = await token({ email: pending.email, email_verified: pending.verified, ...(pending.nonce ? { nonce: pending.nonce } : {}) });
      return json({ id_token: idToken, access_token: randomBytes(16).toString("hex"), token_type: "Bearer", expires_in: 3600, scope: "openid email profile" });
    }
    if (pathname === "/logout") {
      const back = searchParams.get("post_logout_redirect_uri");
      if (!back) return new Response("Signed out", { headers: { "content-type": "text/plain" } });
      const target = new URL(back);
      if (searchParams.get("state")) target.searchParams.set("state", searchParams.get("state")!);
      return new Response(null, { status: 302, headers: { location: target.toString() } });
    }
    return new Response("Not found", { status: 404 });
  }

  return {
    url,
    clientId,
    fetch: (input, init) => handle(new Request(new URL(input, url), init)),
    token,
    listen(port) {
      server = createServer(async (req, res) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          const headers = new Headers();
          for (const [name, value] of Object.entries(req.headers)) {
            if (typeof value === "string") headers.set(name, value);
            else if (Array.isArray(value)) for (const v of value) headers.append(name, v);
          }
          const hasBody = req.method !== "GET" && req.method !== "HEAD";
          const response = await handle(new Request(`${url}${req.url ?? "/"}`, { method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined }));
          res.writeHead(response.status, Object.fromEntries(response.headers));
          res.end(Buffer.from(await response.arrayBuffer()));
        } catch (err) {
          res.writeHead(500);
          res.end(String(err));
        }
      });
      return new Promise((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(port, "127.0.0.1", () => resolve());
      });
    },
    close() {
      return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
    },
  };
}
