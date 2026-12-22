import { describe, expect, it, vi } from "vitest";
import { openAccountUrl, type OpenAccountUrlDeps } from "./account";

describe("openAccountUrl", () => {
  function openDeps(overrides: Partial<OpenAccountUrlDeps> = {}) {
    const calls: { url: string; init?: RequestInit }[] = [];
    return {
      calls,
      navigate: vi.fn<(url: string) => void>(),
      reload: vi.fn<() => void>(),
      fetch: async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return Response.json({ url: "https://billing.example.test/session" });
      },
      ...overrides,
    };
  }

  it("POSTs /api/* URLs with x-requested-with and navigates to the returned destination", async () => {
    const d = openDeps();
    await openAccountUrl("/api/billing", d);
    expect(d.calls).toEqual([{ url: "/api/billing", init: { method: "POST", headers: { "x-requested-with": "QueryCast" } } }]);
    expect(d.navigate).toHaveBeenCalledWith("https://billing.example.test/session");
  });

  it("reloads on 401 so an expired session returns to sign-in instead of raw JSON", async () => {
    const d = openDeps({ fetch: async () => Response.json({ error: "Unauthorized" }, { status: 401 }) });
    await openAccountUrl("/api/billing", d);
    expect(d.reload).toHaveBeenCalledOnce();
    expect(d.navigate).not.toHaveBeenCalled();
  });

  it("surfaces server errors and rejects unsafe redirect destinations", async () => {
    const failed = openDeps({ fetch: async () => Response.json({ error: "Billing is unavailable." }, { status: 502 }) });
    await expect(openAccountUrl("/api/billing", failed)).rejects.toThrow("Billing is unavailable.");

    const unsafe = openDeps({ fetch: async () => Response.json({ url: "javascript:alert(1)" }) });
    await expect(openAccountUrl("/api/billing", unsafe)).rejects.toThrow(/Could not open billing/);
    expect(unsafe.navigate).not.toHaveBeenCalled();

    const unsafeDirect = openDeps();
    await expect(openAccountUrl("javascript:alert(1)", unsafeDirect)).rejects.toThrow(/Could not open billing/);
    expect(unsafeDirect.navigate).not.toHaveBeenCalled();
  });

  it("navigates directly for safe non-API URLs without POSTing", async () => {
    const d = openDeps();
    await openAccountUrl("/billing", d);
    expect(d.calls).toEqual([]);
    expect(d.navigate).toHaveBeenCalledWith("/billing");
  });
});
