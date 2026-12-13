import { describe, expect, it, vi } from "vitest";
import { deleteAccount, takeAccountDeletedNotice, type AccountDeps } from "./account";

function memoryStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

function deps(overrides: Partial<AccountDeps> = {}) {
  const calls: { url: string; init?: RequestInit }[] = [];
  return {
    calls,
    leave: vi.fn<() => void>(),
    fetch: async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status: 204 });
    },
    storage: memoryStorage(),
    ...overrides,
  };
}

describe("deleteAccount", () => {
  it("asks the server to delete the signed-in account, then leaves for the sign-in page", async () => {
    const d = deps();
    await deleteAccount(d);
    expect(d.calls).toEqual([{ url: "/api/me", init: { method: "DELETE" } }]);
    expect(d.leave).toHaveBeenCalledOnce();
  });

  it("leaves a notice the sign-in page shows once", async () => {
    const d = deps();
    await deleteAccount(d);
    expect(takeAccountDeletedNotice(d.storage)).toBe(true);
    expect(takeAccountDeletedNotice(d.storage)).toBe(false);
  });

  it("fails with the server's message and stays signed in when the server refuses", async () => {
    const d = deps({ fetch: async () => Response.json({ error: "Internal server error" }, { status: 500 }) });
    await expect(deleteAccount(d)).rejects.toThrow("Couldn't delete your account: Internal server error");
    expect(d.leave).not.toHaveBeenCalled();
    expect(takeAccountDeletedNotice(d.storage)).toBe(false);
  });

  it("works without browser storage", async () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } };
    const d = deps({ storage: broken });
    await deleteAccount(d);
    expect(d.leave).toHaveBeenCalledOnce();
    expect(takeAccountDeletedNotice(broken)).toBe(false);
  });
});
