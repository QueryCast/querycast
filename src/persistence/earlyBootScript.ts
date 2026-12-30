/**
 * Inlined into `index.html` `<head>` (and hashed into the server's CSP `script-src`) so `/api/config`, `/api/me`, and
 * the initial report/share fetch start immediately on HTML arrival without an extra network round trip.
 */
export const EARLY_BOOT_SCRIPT = `(() => {
  if (typeof window === "undefined" || window.location.hash.startsWith("#gallery")) return;
  const map = new Map();
  globalThis.__qcEarlyFetch = map;
  const start = (key, url, init) => {
    const p = fetch(url, init);
    p.then(() => undefined, () => undefined);
    map.set(key, p);
  };
  start("config", "/api/config");
  const path = window.location.pathname;
  const share = /^\\/[se]\\/([^/]+)\\/?$/.exec(path);
  const report = /^\\/r\\/([^/]+)\\/?$/.exec(path);
  const version = /^\\/r\\/([^/]+)\\/versions\\/([^/]+)\\/?$/.exec(path);
  if (share) {
    try {
      const token = decodeURIComponent(share[1]);
      start(\`share:\${token}\`, "/api/share", { headers: { "X-QueryCast-Share-Token": token } });
    } catch {}
  } else if (report) {
    start("me", "/api/me");
    try {
      const id = decodeURIComponent(report[1]);
      const url = \`/api/reports/\${encodeURIComponent(id)}\`;
      start(\`get:\${url}\`, url);
    } catch {}
  } else if (version) {
    start("me", "/api/me");
    try {
      const id = decodeURIComponent(version[1]);
      const vid = decodeURIComponent(version[2]);
      const url = \`/api/reports/\${encodeURIComponent(id)}/versions/\${encodeURIComponent(vid)}\`;
      start(\`get:\${url}\`, url);
    } catch {}
  } else if (path === "/") {
    start("me", "/api/me");
  }
})();`;
