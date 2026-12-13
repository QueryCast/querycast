// Values come from the report's data, which anyone who can edit a sheet controls, so only safe schemes ever become a
// link or an image source.
import { isSafeHref } from "../document/richText";

export function safeLinkHref(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const href = value.trim();
  if (!isSafeHref(href) || /^mailto:$/i.test(href)) return null;
  return href;
}

export function safeImageSrc(value: unknown): string | null {
  const href = safeLinkHref(value);
  return href !== null && /^https?:/i.test(href) ? href : null;
}

export function displayUrl(href: string): string {
  if (/^mailto:/i.test(href)) return href.slice("mailto:".length);
  const text = href.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "");
  return text || href;
}
