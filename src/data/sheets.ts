import type { SheetRef } from "../document/types";
import { SheetError } from "./sheetErrors";

export type { SheetRef };
export { SheetError };

export function parseSheetUrl(input: string): SheetRef {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new SheetError("That is not a URL. Paste the link to a Google Sheet.");
  }
  const match =
    url.hostname === "docs.google.com"
      ? /^\/spreadsheets\/(?:u\/\d+\/)?d\/(?:e\/(2PACX-[\w-]+)|([\w-]+))(?:\/|$)/.exec(url.pathname)
      : null;
  if (!match) throw new SheetError("That is not a Google Sheets link (docs.google.com/spreadsheets/d/...).");

  // The tab you are looking at is in the fragment; query parameters are the fallback (pub links).
  const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
  const gid = (hash.get("gid") ?? url.searchParams.get("gid") ?? "").trim();
  const range = (hash.get("range") ?? url.searchParams.get("range") ?? "").trim();
  const ref: SheetRef = match[1] ? { id: match[1], published: true } : { id: match[2]!, published: false };
  if (/^\d+$/.test(gid)) ref.gid = gid;
  if (range) ref.range = range;
  return ref;
}
