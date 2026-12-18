/**
 * The server imports this too: the wire carries only the raw reason and both sides read its meaning here. `credential`
 * failures stop every source on the connection until its owner reconnects; `sheet` failures stop the source until it is
 * picked again; `temporary` ones are retried by a later view after a backoff.
 */

import { BAD_TAB_OR_RANGE_MESSAGE } from "./sheetErrors";

/** `null` on a binding means manual only. */
export const FRESHNESS_CHOICES = [900, 3600, 4 * 3600, 12 * 3600, 86_400] as const;
export type FreshnessChoice = (typeof FRESHNESS_CHOICES)[number];
export const DEFAULT_FRESHNESS_SECONDS: FreshnessChoice = 3600;
export const isFreshnessChoice = (value: unknown): value is FreshnessChoice => (FRESHNESS_CHOICES as readonly unknown[]).includes(value);

export type ReasonFix = "reconnect" | "pick-again" | "pick-smaller-range";

type Rule = {
  kind: "credential" | "sheet" | "temporary";
  status: 403 | 404 | 409 | 413 | 422 | 429 | 502 | 503;
  /** Short, no full stop. `{mb}`: the server's refresh cap. */
  notice: string;
  /** What happened and what to do. `{mb}`: the server's refresh cap. */
  message: string;
  fix?: ReasonFix;
};

const EXPIRED = "Google connection expired";
const credential = (message = `${EXPIRED}. Reconnect Google.`) => ({ kind: "credential" as const, status: 409 as const, notice: EXPIRED, message, fix: "reconnect" as const });
function sheet<S extends Rule["status"], F extends ReasonFix = "pick-again">(status: S, notice: string, fix?: F) {
  const how = fix ?? ("pick-again" as F);
  return { kind: "sheet" as const, status, notice, message: `${notice}. ${how === "pick-again" ? "Pick it again." : "Pick a smaller range."}`, fix: how };
}
const temporary = <S extends Rule["status"]>(status: S, message: string) => ({ kind: "temporary" as const, status, notice: message.replace(/\.$/, ""), message });

const RULES = {
  invalid_grant: credential(),
  undecryptable: credential(),
  credential_broken: credential(),
  not_connected: credential("Connect Google first."),
  no_access: sheet(403, "The connected Google account can't read this sheet any more"),
  not_found: sheet(404, "Can't read this tab any more"),
  too_large: { ...sheet(413, "Sheet is over {mb} MB", "pick-smaller-range"), message: "Sheet is over {mb} MB, so it can't be refreshed. Pick a smaller range." },
  account_replaced: sheet(409, "The Google account that picked this sheet was replaced"),
  rate_limited: temporary(429, "Google is busy. Try again in a minute."),
  unavailable: temporary(503, "Couldn't reach Google. Try again."),
  storage_full: { ...temporary(413, "This workspace has no room for the sheet's new data. Delete reports or files to make room, then try again."), notice: "No storage left for this sheet's new data" },
  no_capacity: temporary(503, "The server is busy refreshing other data sources. Try again in a minute."),
  // A public sheet has no tab picker, and sharing it again fixes it, so none of these stop it for good.
  not_shared: {
    ...temporary(403, 'Google won\'t let QueryCast read this sheet. In Google Sheets choose Share > "Anyone with the link", or File > Share > Publish to the web, then try again.'),
    notice: "Google isn't sharing this sheet any more",
  },
  sheet_gone: temporary(404, "Sheet not found. It may have been deleted, or the link is wrong."),
  bad_tab: temporary(422, BAD_TAB_OR_RANGE_MESSAGE),
  sheet_too_large: { ...temporary(413, "This sheet is over {mb} MB, the most this server reads. Link to a smaller range."), notice: "Sheet is over {mb} MB" },
  empty: temporary(422, "The sheet's range is empty, so there is nothing to refresh."),
  rejected: temporary(502, "Google refused the refresh. Try again."),
  error: temporary(502, "The refresh failed. Try again."),
} as const satisfies Record<string, Rule>;

export type RefreshReason = keyof typeof RULES;
type ReasonsOfKind<K extends Rule["kind"]> = { [R in RefreshReason]: (typeof RULES)[R]["kind"] extends K ? R : never }[RefreshReason];
export type CredentialBrokenReason = ReasonsOfKind<"credential">;
export type SheetBrokenReason = ReasonsOfKind<"sheet">;
/** The binding is marked `broken` with it and not retried until it is fixed. */
export type BrokenReason = CredentialBrokenReason | SheetBrokenReason;

const reasons = Object.keys(RULES) as RefreshReason[];
export const CREDENTIAL_BROKEN_REASONS = reasons.filter((r) => RULES[r].kind === "credential") as readonly CredentialBrokenReason[];
export const SHEET_BROKEN_REASONS = reasons.filter((r) => RULES[r].kind === "sheet") as readonly SheetBrokenReason[];
export const BROKEN_REASONS: readonly BrokenReason[] = [...CREDENTIAL_BROKEN_REASONS, ...SHEET_BROKEN_REASONS];

export const isRefreshReason = (value: unknown): value is RefreshReason => typeof value === "string" && Object.prototype.hasOwnProperty.call(RULES, value);
export const isBrokenReason = (value: unknown): value is BrokenReason => isRefreshReason(value) && RULES[value].kind !== "temporary";
export const isCredentialReason = (value: unknown): value is CredentialBrokenReason => isRefreshReason(value) && RULES[value].kind === "credential";

const withCap = (text: string, limitMb: number | undefined) => text.replace("{mb}", String(limitMb ?? 50));

export const reasonStatus = (reason: RefreshReason): Rule["status"] => RULES[reason].status;
export const reasonMessage = (reason: RefreshReason, options: { limitMb?: number } = {}): string => withCap(RULES[reason].message, options.limitMb);
export const reasonNotice = (reason: RefreshReason, options: { limitMb?: number } = {}): string => withCap(RULES[reason].notice, options.limitMb);
export const reasonFix = (reason: RefreshReason): ReasonFix | undefined => (RULES[reason] as Rule).fix;
