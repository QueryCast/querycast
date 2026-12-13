import { describe, expect, it } from "vitest";
import { detectServer } from "./serverConfig";

const respond = (body: string, init: ResponseInit) => async () => new Response(body, init);
const json = { headers: { "content-type": "application/json" } };

describe("detectServer", () => {
  it("returns the server's config when it answers with its JSON", async () => {
    expect(await detectServer(respond(JSON.stringify({ server: true, auth: "none", maxSnapshotMb: 50 }), json))).toEqual({
      server: true,
      auth: "none",
      maxSnapshotMb: 50,
    });
    expect((await detectServer(respond(JSON.stringify({ server: true, auth: "accounts" }), json)))?.auth).toBe("accounts");
  });

  it("reads the snapshot limit, and has none when the server does not send a usable one", async () => {
    expect((await detectServer(respond(JSON.stringify({ server: true, maxSnapshotMb: 0.5 }), json)))?.maxSnapshotMb).toBe(0.5);
    expect((await detectServer(respond(JSON.stringify({ server: true }), json)))?.maxSnapshotMb).toBeNull();
    expect((await detectServer(respond(JSON.stringify({ server: true, maxSnapshotMb: "lots" }), json)))?.maxSnapshotMb).toBeNull();
    expect((await detectServer(respond(JSON.stringify({ server: true, maxSnapshotMb: -1 }), json)))?.maxSnapshotMb).toBeNull();
  });

  it("reads runtime Google config from /api/config with or without apiKey", async () => {
    expect(
      await detectServer(
        respond(
          JSON.stringify({
            server: true,
            auth: "none",
            google: { clientId: " 123-abc.apps.googleusercontent.com ", apiKey: " picker-key " },
          }),
          json,
        ),
      ),
    ).toEqual({
      server: true,
      auth: "none",
      maxSnapshotMb: null,
      google: { clientId: "123-abc.apps.googleusercontent.com", apiKey: "picker-key" },
    });

    expect(
      await detectServer(
        respond(JSON.stringify({ server: true, auth: "none", google: { clientId: "123-abc", apiKey: "" }, googleConnect: true }), json),
      ),
    ).toEqual({
      server: true,
      auth: "none",
      maxSnapshotMb: null,
      google: { clientId: "123-abc" },
      googleConnect: true,
    });

    expect(
      await detectServer(
        respond(JSON.stringify({ server: true, auth: "none", google: { clientId: "   ", apiKey: "picker-key" }, googleConnect: true }), json),
      ),
    ).toEqual({ server: true, auth: "none", maxSnapshotMb: null });
  });

  it("reads whether the server can connect Google, only alongside the Google client config", async () => {
    const google = { clientId: "123-abc.apps.googleusercontent.com", apiKey: "picker-key" };
    expect((await detectServer(respond(JSON.stringify({ server: true, auth: "none", google, googleConnect: true }), json)))?.googleConnect).toBe(true);
    expect((await detectServer(respond(JSON.stringify({ server: true, auth: "none", google: { clientId: google.clientId }, googleConnect: true }), json)))?.googleConnect).toBe(true);
    expect((await detectServer(respond(JSON.stringify({ server: true, auth: "none", google }), json)))?.googleConnect).toBeUndefined();
    expect((await detectServer(respond(JSON.stringify({ server: true, auth: "none", googleConnect: true }), json)))?.googleConnect).toBeUndefined();
    expect((await detectServer(respond(JSON.stringify({ server: true, auth: "none", google, googleConnect: "yes" }), json)))?.googleConnect).toBeUndefined();
  });

  it("asks for /api/config on the app's own origin", async () => {
    let asked = "";
    await detectServer(async (url) => {
      asked = url;
      return new Response("", { status: 404 });
    });
    expect(asked).toBe("/api/config");
  });

  it("is a static app when the path is a 404 or the app's own HTML", async () => {
    expect(await detectServer(respond("nope", { status: 404 }))).toBeNull();
    expect(await detectServer(respond("<!doctype html>", { headers: { "content-type": "text/html" } }))).toBeNull();
  });

  it("is a static app when the JSON is not a server's config", async () => {
    expect(await detectServer(respond("{}", json))).toBeNull();
    expect(await detectServer(respond("null", json))).toBeNull();
  });

  it("is a static app when the request fails", async () => {
    expect(
      await detectServer(async () => {
        throw new TypeError("Failed to fetch");
      }),
    ).toBeNull();
  });

  it("reads the sign-in methods of a server with accounts, treating anything unusable as off", async () => {
    const body = { server: true, auth: "accounts", maxSnapshotMb: 500, signIn: { password: true, google: "yes", oidc: true, workspaces: "personal" } };
    expect(await detectServer(respond(JSON.stringify(body), json))).toEqual({
      server: true,
      auth: "accounts",
      maxSnapshotMb: 500,
      signIn: { password: true, google: false, microsoft: false, oidc: true, workspaces: "personal" },
    });
  });

  it("treats an unknown sign-in mode as none", async () => {
    expect(await detectServer(respond(JSON.stringify({ server: true, auth: "password" }), json))).toEqual({ server: true, auth: "none", maxSnapshotMb: null });
  });
});
