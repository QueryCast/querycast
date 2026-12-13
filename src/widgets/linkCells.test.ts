import { describe, expect, it } from "vitest";
import { displayUrl, safeImageSrc, safeLinkHref } from "./linkCells";

describe("safeLinkHref", () => {
  it("links http, https and mailto addresses", () => {
    expect(safeLinkHref("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(safeLinkHref("http://example.com")).toBe("http://example.com");
    expect(safeLinkHref("mailto:sales@example.com")).toBe("mailto:sales@example.com");
    expect(safeLinkHref("  https://example.com  ")).toBe("https://example.com");
  });

  it("never links script or data URLs, bare text or non-strings", () => {
    expect(safeLinkHref("javascript:alert(1)")).toBeNull();
    expect(safeLinkHref("JaVaScRiPt:alert(1)")).toBeNull();
    expect(safeLinkHref("data:text/html,<script>")).toBeNull();
    expect(safeLinkHref("example.com")).toBeNull();
    expect(safeLinkHref("ftp://example.com")).toBeNull();
    expect(safeLinkHref(null)).toBeNull();
    expect(safeLinkHref(42)).toBeNull();
  });
});

describe("safeImageSrc", () => {
  it("loads only http and https images", () => {
    expect(safeImageSrc("https://cdn.example.com/a.png")).toBe("https://cdn.example.com/a.png");
    expect(safeImageSrc("http://cdn.example.com/a.png")).toBe("http://cdn.example.com/a.png");
    expect(safeImageSrc("mailto:a@b.c")).toBeNull();
    expect(safeImageSrc("javascript:alert(1)")).toBeNull();
    expect(safeImageSrc("data:image/svg+xml,<svg onload=alert(1)>")).toBeNull();
    expect(safeImageSrc("")).toBeNull();
  });
});

describe("displayUrl", () => {
  it("drops the scheme, www and a trailing slash", () => {
    expect(displayUrl("https://www.example.com/")).toBe("example.com");
    expect(displayUrl("https://example.com/products/42")).toBe("example.com/products/42");
    expect(displayUrl("http://example.com/a?b=1")).toBe("example.com/a?b=1");
    expect(displayUrl("mailto:sales@example.com")).toBe("sales@example.com");
  });

  it("leaves an email address's own www. alone, and never links an empty mailto", () => {
    expect(displayUrl("mailto:www.sales@example.com")).toBe("www.sales@example.com");
    expect(safeLinkHref("mailto:")).toBeNull();
  });
});
