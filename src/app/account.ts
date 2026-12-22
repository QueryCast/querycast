export type AccountDeps = {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  leave: () => void;
};

const NOTICE_KEY = "querycast:account-deleted";

/** Deleting the account ends its sessions on the server; going home then shows the sign-in page with the notice. */
export async function deleteAccount({ fetch, storage, leave }: AccountDeps): Promise<void> {
  const res = await fetch("/api/me", { method: "DELETE" });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    const reason = typeof body?.error === "string" ? body.error : `the server answered ${res.status}`;
    throw new Error(`Couldn't delete your account: ${reason}`);
  }
  try {
    storage.setItem(NOTICE_KEY, "1");
  } catch {
  }
  leave();
}

export type OpenAccountUrlDeps = {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  navigate: (url: string) => void;
  reload: () => void;
};

const SAFE_REDIRECT = /^(?:https?:\/\/|\/(?!\/))/i;

/**
 * `/api/*` plan endpoints run as POST (CSRF-protected and able to report errors in-place) and return `{ url }`;
 * any other path or external link is navigated to directly.
 */
export async function openAccountUrl(url: string, { fetch, navigate, reload }: OpenAccountUrlDeps): Promise<void> {
  if (!url.startsWith("/api/")) {
    if (!SAFE_REDIRECT.test(url)) {
      throw new Error("Could not open billing. Try again.");
    }
    navigate(url);
    return;
  }
  const res = await fetch(url, { method: "POST", headers: { "x-requested-with": "QueryCast" } });
  if (res.status === 401) {
    reload();
    return;
  }
  const body = (await res.json().catch(() => null)) as { url?: unknown; error?: unknown } | null;
  if (!res.ok) {
    throw new Error(typeof body?.error === "string" ? body.error : `Could not open billing (${res.status}).`);
  }
  if (typeof body?.url !== "string" || !SAFE_REDIRECT.test(body.url)) {
    throw new Error("Could not open billing. Try again.");
  }
  navigate(body.url);
}

export function takeAccountDeletedNotice(storage: Pick<Storage, "getItem" | "removeItem">): boolean {
  try {
    if (storage.getItem(NOTICE_KEY) === null) return false;
    storage.removeItem(NOTICE_KEY);
    return true;
  } catch {
    return false;
  }
}
