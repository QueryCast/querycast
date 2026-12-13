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

export function takeAccountDeletedNotice(storage: Pick<Storage, "getItem" | "removeItem">): boolean {
  try {
    if (storage.getItem(NOTICE_KEY) === null) return false;
    storage.removeItem(NOTICE_KEY);
    return true;
  } catch {
    return false;
  }
}
