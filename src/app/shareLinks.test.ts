import { describe, expect, it, vi } from "vitest";
import { createEmptyReport } from "../document/factory";
import {
  createShareLink,
  embedCode,
  embedUrlOf,
  expiryInputToIso,
  joinEditLink,
  listShareLinks,
  resetShareLink,
  resolveShareLink,
  revokeShareLink,
  SHARE_TOKEN_HEADER,
  shareLinkUrl,
  shareUrlOf,
  viewLinkBaseUrl,
} from "./shareLinks";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("shareLinks client helpers", () => {
  it("resolves active, expired and inactive share links via the request header", async () => {
    const report = createEmptyReport("Shared Q4");
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(url).toBe("/api/share");
      const token = headers.get(SHARE_TOKEN_HEADER);
      if (token === "good") {
        return jsonResponse({
          role: "view",
          report: {
            id: report.id,
            name: report.name,
            rev: 1,
            createdAt: "2026-11-27T00:00:00.000Z",
            updatedAt: "2026-11-27T00:00:00.000Z",
            report,
          },
        });
      }
      if (token === "old") return jsonResponse({ status: "expired", error: "This link has expired" }, 410);
      return jsonResponse({ status: "inactive", error: "This link is no longer active" }, 404);
    });

    const ok = await resolveShareLink("good", { fetch: fetcher });
    expect(ok.kind).toBe("ok");
    if (ok.kind !== "ok") throw new Error("expected ok share link");
    expect(ok.role).toBe("view");
    expect(ok.report.name).toBe("Shared Q4");

    expect(await resolveShareLink("old", { fetch: fetcher })).toEqual({ kind: "expired" });
    expect(await resolveShareLink("gone", { fetch: fetcher })).toEqual({ kind: "inactive" });
  });

  it("resolves an edit link to its report's name only: the report opens after joining", async () => {
    const fetcher = vi.fn(async () => jsonResponse({ role: "edit", name: "Q4 Sales" }));
    expect(await resolveShareLink("edit-token", { fetch: fetcher })).toEqual({ kind: "edit", name: "Q4 Sales" });
  });

  it("joins an edit link with the token in the share header; the session cookie says who joins", async () => {
    const seen: { url: string; method?: string; token: string | null }[] = [];
    const answers: Record<string, Response> = {
      good: jsonResponse({ reportId: "r_1" }),
      stale: jsonResponse({ error: "Unauthorized" }, 401),
      unverified: jsonResponse({ error: "Your account isn't allowed on this server" }, 403),
      old: jsonResponse({ status: "expired" }, 410),
      gone: jsonResponse({ status: "inactive" }, 404),
    };
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const token = headers.get(SHARE_TOKEN_HEADER);
      seen.push({ url, method: init?.method, token });
      return answers[token ?? ""]!;
    });

    expect(await joinEditLink("good", { fetch: fetcher })).toEqual({ kind: "ok", reportId: "r_1" });
    expect(seen[0]).toEqual({ url: "/api/share/join", method: "POST", token: "good" });
    expect(await joinEditLink("stale", { fetch: fetcher })).toEqual({ kind: "signin" });
    expect(await joinEditLink("unverified", { fetch: fetcher })).toEqual({ kind: "not-allowed" });
    expect(await joinEditLink("old", { fetch: fetcher })).toEqual({ kind: "expired" });
    expect(await joinEditLink("gone", { fetch: fetcher })).toEqual({ kind: "inactive" });
  });

  it("gives each link the URL the server keeps for its owner, after create, reset and on every list", async () => {
    const link = {
      id: "link_1",
      reportId: "rep_1",
      label: "Clients",
      role: "view" as const,
      expiresAt: null,
      createdAt: "2026-11-27T00:00:00.000Z",
      expired: false,
    };
    const origin = "https://studio.example.com";

    const created = await createShareLink(
      "rep_1",
      { label: "Clients" },
      { fetch: async () => jsonResponse({ link: { ...link, url: "/s/tok_v1" }, token: "tok_v1", url: "/s/tok_v1" }, 201) },
    );
    expect(shareUrlOf(created.link, origin)).toBe("https://studio.example.com/s/tok_v1");
    expect(shareLinkUrl("tok_v1", origin)).toBe("https://studio.example.com/s/tok_v1");
    expect(embedUrlOf(created.link, origin)).toBe("https://studio.example.com/e/tok_v1");
    expect(embedCode("https://studio.example.com/e/tok_v1", { width: 800, height: 600, title: `Q4 "Board" <pack> & co` })).toBe(
      `<iframe src="https://studio.example.com/e/tok_v1" width="800" height="600" title="Q4 &quot;Board&quot; &lt;pack> &amp; co" style="border:0" loading="lazy"></iframe>`,
    );

    const reset = await resetShareLink("rep_1", "link_1", {
      fetch: async () => jsonResponse({ link: { ...link, url: "/s/tok_v2" }, token: "tok_v2", url: "/s/tok_v2" }),
    });
    expect(shareUrlOf(reset.link, origin)).toBe("https://studio.example.com/s/tok_v2");

    const old = { ...link, id: "link_0", url: null };
    const listed = await listShareLinks("rep_1", {
      fetch: async () => jsonResponse({ links: [{ ...link, url: "/s/tok_v2" }, old], maxLinks: 20 }),
    });
    expect(listed.links.map((l) => shareUrlOf(l, origin))).toEqual(["https://studio.example.com/s/tok_v2", null]);
    expect(embedUrlOf(old, origin)).toBeNull();

    await revokeShareLink("rep_1", "link_1", { fetch: async () => new Response(null, { status: 204 }) });

    await expect(
      createShareLink(
        "rep_1",
        { label: "21st" },
        { fetch: async () => jsonResponse({ error: "This report already has the maximum of 20 share links." }, 409) },
      ),
    ).rejects.toThrow(/maximum of 20 share links/);
  });

  it("converts a YYYY-MM-DD expiry date input to end-of-day ISO string or null when empty", () => {
    expect(expiryInputToIso("")).toBeNull();
    expect(expiryInputToIso("   ")).toBeNull();
    const iso = expiryInputToIso("2026-12-31");
    expect(iso).not.toBeNull();
    const d = new Date(iso!);
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(11);
    expect(d.getDate()).toBe(31);
    expect(d.getHours()).toBe(23);
    expect(d.getMinutes()).toBe(59);
  });

  it("derives the canonical view-mode base URL for share links and report routes", () => {
    expect(viewLinkBaseUrl({ origin: "https://studio.example.com", pathname: "/s/tok_abc" })).toBe(
      "https://studio.example.com/s/tok_abc",
    );
    expect(viewLinkBaseUrl({ origin: "https://studio.example.com", pathname: "/s/tok_abc/" })).toBe(
      "https://studio.example.com/s/tok_abc",
    );
    expect(viewLinkBaseUrl({ origin: "https://studio.example.com", pathname: "/r/rep_1" })).toBe(
      "https://studio.example.com/r/rep_1#view",
    );
  });
});
