/** `message` is shown to the user as is. */
export class SheetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SheetError";
  }
}

export type GoogleAuthErrorCode =
  | "not-configured"
  | "sign-in-required"
  | "grant-required"
  | "no-access"
  | "cancelled"
  | "popup-blocked"
  | "auth-failed";

export class GoogleAuthError extends SheetError {
  readonly code: GoogleAuthErrorCode;

  constructor(code: GoogleAuthErrorCode, message: string) {
    super(message);
    this.name = "GoogleAuthError";
    this.code = code;
  }
}

export const BAD_TAB_OR_RANGE_MESSAGE =
  "Google could not find that tab or range. Check the link points at an existing tab and a valid range.";
export const SIGN_IN_EXPIRED_MESSAGE = "Your Google sign-in has expired. Sign in again to refresh this sheet.";
export const NO_ACCESS_MESSAGE = "You don't have access to this sheet";
export const GRANT_REQUIRED_MESSAGE = "Grant QueryCast access to this sheet in Google Drive.";
export const OFFLINE_MESSAGE = "You appear to be offline, so the sheet could not be fetched.";
