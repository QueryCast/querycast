export function formatExactTime(iso: string, locale?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

export function formatRelativeTime(iso: string, now: number | Date = Date.now(), locale?: string): string {
  const date = new Date(iso);
  const ts = date.getTime();
  if (Number.isNaN(ts)) return iso;
  const nowDate = now instanceof Date ? now : new Date(now);
  const diffSec = Math.floor((nowDate.getTime() - ts) / 1000);

  if (diffSec < 45) return "just now";
  const diffMin = Math.round(diffSec / 60);
  if (diffMin === 1) return "1 minute ago";
  if (diffMin < 45) return `${diffMin} minutes ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr === 1) return "1 hour ago";
  if (diffHr < 22) return `${diffHr} hours ago`;
  if (diffHr < 36) return "yesterday";
  const diffDays = Math.round(diffHr / 24);
  if (diffDays < 7) return `${diffDays} days ago`;

  const sameYear = date.getFullYear() === nowDate.getFullYear();
  return new Intl.DateTimeFormat(locale, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" }).format(date);
}

export function formatLastEdited(iso: string, now: number | Date = Date.now(), locale?: string): string {
  return `Edited ${formatRelativeTime(iso, now, locale)}`;
}

export function formatClockTime(value: string | Date, now: Date = new Date(), locale?: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return typeof value === "string" ? value : "";
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(date);
  if (date.toDateString() === now.toDateString()) return time;
  return `${new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(date)}, ${time}`;
}
