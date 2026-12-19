const STORE_KEY = "__qcEarlyFetch";

/** Consumes a one-shot fetch started by `public/early-boot.js` before the main bundle parsed. */
export function takeEarlyFetch(key: string): Promise<Response> | null {
  const map = (globalThis as Record<string, unknown>)[STORE_KEY];
  if (!(map instanceof Map)) return null;
  const pending = map.get(key) as Promise<Response> | undefined;
  if (!pending) return null;
  map.delete(key);
  return pending;
}
