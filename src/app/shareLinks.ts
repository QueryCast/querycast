// Share-link tokens travel in the URL path (/s/<token>) and X-QueryCast-Share-Token header, never a cookie.
import { SHARE_TOKEN_HEADER, toStored, type FetchLike } from "../persistence/httpRepositories";
import { takeEarlyFetch } from "../persistence/earlyFetch";
import type { ReportSummary, StoredReport } from "../persistence/repositories";
import { parseShareRouteToken } from "./earlyStart";

export { SHARE_TOKEN_HEADER };

export type ShareLinkRole = "view" | "edit";

export type ShareLinkMember = { userId: string; email: string; joinedAt: string };

export type ShareLinkSummary = {
  id: string;
  reportId: string;
  label: string;
  role: ShareLinkRole;
  expiresAt: string | null;
  createdAt: string;
  expired: boolean;
  /** Other sites may frame its embed page, if the server allows them. Only ever true on a view link. */
  embed: boolean;
  url: string | null;
  members?: ShareLinkMember[];
};

export type ShareLinkListResponse = {
  links: ShareLinkSummary[];
  maxLinks: number;
  /** The sites the server lets embed links, `*` for any. Empty: embedding is off on this server. */
  embedOrigins: string[];
};

export type ShareLinkCreated = {
  link: ShareLinkSummary;
  token: string;
  url: string;
};

export type ShareResolveResult =
  | { kind: "ok"; role: ShareLinkRole; report: StoredReport; madeWithBadge: boolean; abuseEmail: string | null }
  | { kind: "edit"; name: string }
  | { kind: "expired" }
  | { kind: "removed" }
  | { kind: "inactive" };

export type JoinResult =
  | { kind: "ok"; reportId: string }
  | { kind: "signin" }
  | { kind: "not-allowed" }
  | { kind: "expired" }
  | { kind: "removed" }
  | { kind: "inactive" };

/** 410 means expired, or removed by the server's operator. */
async function goneKind(res: Response): Promise<"expired" | "removed"> {
  const body = (await res.json().catch(() => null)) as { status?: string } | null;
  return body?.status === "removed" ? "removed" : "expired";
}

export type ShareClientOptions = {
  baseUrl?: string;
  fetch?: FetchLike;
};

export function shareLinkUrl(token: string, origin?: string): string {
  const base = origin ?? (typeof window !== "undefined" ? window.location.origin : "");
  return `${base}/s/${encodeURIComponent(token)}`;
}

export function shareUrlOf(link: Pick<ShareLinkSummary, "url">, origin?: string): string | null {
  if (!link.url) return null;
  return `${origin ?? (typeof window !== "undefined" ? window.location.origin : "")}${link.url}`;
}

export function embedUrlOf(link: Pick<ShareLinkSummary, "url">, origin?: string): string | null {
  const token = link.url ? parseShareRouteToken(link.url) : null;
  if (token === null) return null;
  return `${origin ?? (typeof window !== "undefined" ? window.location.origin : "")}/e/${encodeURIComponent(token)}`;
}

const attribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export function embedCode(url: string, { width, height, title }: { width: number; height: number; title: string }): string {
  return `<iframe src="${attribute(url)}" width="${width}" height="${height}" title="${attribute(title)}" style="border:0" loading="lazy"></iframe>`;
}

export function viewLinkBaseUrl(location: Pick<Location, "origin" | "pathname">): string {
  const shareToken = parseShareRouteToken(location.pathname);
  if (shareToken !== null) return shareLinkUrl(shareToken, location.origin);
  return `${location.origin}${location.pathname}#view`;
}

export function todayDateInputValue(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function expiryInputToIso(dateValue: string): string | null {
  const trimmed = dateValue.trim();
  if (!trimmed) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day, 23, 59, 59, 999);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body?.error === "string" && body.error.trim()) return body.error;
  } catch {
  }
  return `${fallback} (${res.status})`;
}

async function request(path: string, init: RequestInit | undefined, opts: ShareClientOptions | undefined): Promise<Response> {
  const doFetch = opts?.fetch ?? globalThis.fetch.bind(globalThis);
  const res = await doFetch(`${opts?.baseUrl ?? ""}${path}`, init);
  if (res.status === 401 && !opts?.fetch && typeof window !== "undefined") window.location.reload();
  return res;
}

const enc = encodeURIComponent;
const JSON_HEADERS = { "content-type": "application/json" };

export async function listShareLinks(reportId: string, opts?: ShareClientOptions): Promise<ShareLinkListResponse> {
  const res = await request(`/api/reports/${enc(reportId)}/links`, undefined, opts);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Could not load share links"));
  return (await res.json()) as ShareLinkListResponse;
}

export async function createShareLink(
  reportId: string,
  input: { label: string; role?: ShareLinkRole; expiresAt?: string | null },
  opts?: ShareClientOptions,
): Promise<ShareLinkCreated> {
  const res = await request(
    `/api/reports/${enc(reportId)}/links`,
    {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ label: input.label, role: input.role ?? "view", expiresAt: input.expiresAt ?? null }),
    },
    opts,
  );
  if (!res.ok) throw new Error(await readErrorMessage(res, "Could not create share link"));
  return (await res.json()) as ShareLinkCreated;
}

export async function setShareLinkEmbed(reportId: string, linkId: string, embed: boolean, opts?: ShareClientOptions): Promise<ShareLinkSummary> {
  const res = await request(
    `/api/reports/${enc(reportId)}/links/${enc(linkId)}`,
    { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ embed }) },
    opts,
  );
  if (!res.ok) throw new Error(await readErrorMessage(res, embed ? "Could not turn on embedding" : "Could not turn off embedding"));
  return ((await res.json()) as { link: ShareLinkSummary }).link;
}

export async function removeShareMember(reportId: string, userId: string, opts?: ShareClientOptions): Promise<void> {
  const res = await request(`/api/reports/${enc(reportId)}/grants/${enc(userId)}`, { method: "DELETE" }, opts);
  if (!res.ok) throw new Error(await readErrorMessage(res, "Could not remove access"));
}

export async function joinEditLink(token: string, opts?: ShareClientOptions): Promise<JoinResult> {
  const doFetch = opts?.fetch ?? globalThis.fetch.bind(globalThis);
  const res = await doFetch(`${opts?.baseUrl ?? ""}/api/share/join`, {
    method: "POST",
    headers: { [SHARE_TOKEN_HEADER]: token },
  });
  if (res.ok) return { kind: "ok", reportId: ((await res.json()) as { reportId: string }).reportId };
  if (res.status === 401) return { kind: "signin" };
  if (res.status === 403) return { kind: "not-allowed" };
  if (res.status === 410) return { kind: await goneKind(res) };
  if (res.status === 404) return { kind: "inactive" };
  throw new Error(await readErrorMessage(res, "Could not open share link"));
}

export async function resetShareLink(reportId: string, linkId: string, opts?: ShareClientOptions): Promise<ShareLinkCreated> {
  const res = await request(
    `/api/reports/${enc(reportId)}/links/${enc(linkId)}/reset`,
    { method: "POST" },
    opts,
  );
  if (!res.ok) throw new Error(await readErrorMessage(res, "Could not reset share link"));
  return (await res.json()) as ShareLinkCreated;
}

export async function revokeShareLink(reportId: string, linkId: string, opts?: ShareClientOptions): Promise<void> {
  const res = await request(
    `/api/reports/${enc(reportId)}/links/${enc(linkId)}`,
    { method: "DELETE" },
    opts,
  );
  if (!res.ok) throw new Error(await readErrorMessage(res, "Could not revoke share link"));
}

export async function resolveShareLink(token: string, opts?: ShareClientOptions): Promise<ShareResolveResult> {
  const doFetch = opts?.fetch ?? globalThis.fetch.bind(globalThis);
  const early = !opts?.fetch && !opts?.baseUrl ? takeEarlyFetch(`share:${token}`) : null;
  const res = await (early ?? doFetch(`${opts?.baseUrl ?? ""}/api/share`, {
    headers: { [SHARE_TOKEN_HEADER]: token },
  }));
  if (res.status === 410) return { kind: await goneKind(res) };
  if (res.status === 404) return { kind: "inactive" };
  if (!res.ok) throw new Error(await readErrorMessage(res, "Could not open share link"));
  const body = (await res.json()) as
    | { role: "view"; report: ReportSummary & { report: unknown }; bindings?: unknown; madeWithBadge?: boolean; abuseEmail?: string }
    | { role: "edit"; name: string };
  if (body.role === "edit") return { kind: "edit", name: body.name };
  return {
    kind: "ok",
    role: body.role,
    report: toStored({ ...body.report, bindings: body.bindings }),
    madeWithBadge: body.madeWithBadge === true,
    abuseEmail: body.abuseEmail ?? null,
  };
}

export async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
    }
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    const ok = document.execCommand("copy");
    if (!ok) throw new Error("Clipboard access denied");
  } finally {
    document.body.removeChild(textarea);
  }
}
