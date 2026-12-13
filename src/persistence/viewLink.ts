export const VIEW_MODE_HASH = "#view";

export function isViewMode(hash?: string): boolean {
  const raw = hash ?? (typeof window !== "undefined" ? window.location.hash : "");
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const withoutHash = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  const head = withoutHash.split(/[/?&]/, 1)[0]?.toLowerCase() ?? "";
  return head === "view";
}

export function setViewModeHash(on: boolean): void {
  if (typeof window === "undefined") return;
  const currentHash = window.location.hash;

  if (on) {
    if (isViewMode(currentHash)) return;
    const nextUrl = `${window.location.pathname}${window.location.search}${VIEW_MODE_HASH}`;
    try {
      window.history.replaceState(null, "", nextUrl);
    } catch {
      window.location.hash = VIEW_MODE_HASH;
    }
    return;
  }

  if (!isViewMode(currentHash)) return;
  const cleanUrl = `${window.location.pathname}${window.location.search}`;
  try {
    window.history.replaceState(null, "", cleanUrl);
  } catch {
    window.location.hash = "";
  }
}
