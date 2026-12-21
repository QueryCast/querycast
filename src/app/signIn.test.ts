import { describe, expect, it, vi } from "vitest";
import { checkSignIn } from "./signIn";

const answer = (code: number, body: unknown = {}) => async () => new Response(JSON.stringify(body), { status: code });

function deps(overrides: Partial<Parameters<typeof checkSignIn>[0]> = {}) {
  return { auth: "accounts" as const, search: "", me: answer(200, { email: "ada@example.com", library: true }), rewrite: vi.fn(), ...overrides };
}

describe("checkSignIn", () => {
  it("lets everyone through when the server has no sign-in", async () => {
    const me = vi.fn();
    expect(await checkSignIn(deps({ auth: "none", me }))).toEqual({ kind: "ok", library: true, email: null });
    expect(me).not.toHaveBeenCalled();
  });

  it("lets a signed-in, allowed account through, saying whether it has a library of its own", async () => {
    expect(await checkSignIn(deps())).toEqual({ kind: "ok", library: true, email: "ada@example.com" });
    expect(await checkSignIn(deps({ me: answer(200, { email: "ada@example.com", library: false }) }))).toMatchObject({ kind: "ok", library: false });
  });

  it("asks to sign in when there is no session", async () => {
    expect(await checkSignIn(deps({ me: answer(401) }))).toEqual({ kind: "signin" });
  });

  it("says the account isn't allowed, and whose it is, when the server refuses it", async () => {
    expect(await checkSignIn(deps({ me: answer(403, { error: "Not allowed", email: "eve@example.com" }) }))).toEqual({ kind: "not-allowed", email: "eve@example.com" });
  });

  it("explains a provider sign-in that came back with an error, and takes the error out of the address", async () => {
    const rewrite = vi.fn();
    const state = await checkSignIn(deps({ search: "?error=account_not_linked&tab=2", me: answer(401), rewrite }));
    expect(state).toEqual({ kind: "signin", error: expect.stringMatching(/already has an account/) });
    expect(rewrite).toHaveBeenCalledWith("?tab=2");
  });

  it("fails like any other load error when the server cannot answer", async () => {
    await expect(checkSignIn(deps({ me: answer(500) }))).rejects.toThrow(/500/);
  });
});
