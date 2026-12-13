import type { DataCredentials, DataSource, SheetRef } from "./types";

export const DEFAULT_PRIVATE_SHEET_CREDENTIALS: DataCredentials = "owner";

export function sheetDataCredentials(sheet: Pick<SheetRef, "dataCredentials">): DataCredentials {
  return sheet.dataCredentials ?? DEFAULT_PRIVATE_SHEET_CREDENTIALS;
}

// Server mode never caches viewer-credentialed private sheets (each viewer fetches with their own Google sign-in); local IndexedDB is browser-private.
export function shouldCacheSourceFile(
  source: Pick<DataSource, "kind" | "sheet">,
  mode: "local" | "server",
): boolean {
  if (mode === "local") return true;
  if (source.kind === "sheets" && source.sheet?.private && sheetDataCredentials(source.sheet) === "viewer") {
    return false;
  }
  return true;
}
