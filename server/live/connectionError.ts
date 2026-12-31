/** What goes wrong on a database someone connected with their own login, and how each is answered. */
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { BlockedHost } from "./network";
import { SOURCE_UNAVAILABLE, type LiveBackend } from "./service";

export type ConnectionErrorKind =
  | "blocked_host"
  | "unreachable"
  | "auth_failed"
  | "ssl"
  | "version"
  | "no_access"
  | "not_found"
  | "timeout"
  | "too_large"
  | "cancelled"
  | "busy"
  | "unavailable"
  | "invalid_query"
  | "error";

/** `message` is ours, never the database's: its own text is the `detail`, which goes to the log only. */
export class ConnectionError extends Error {
  constructor(
    readonly kind: ConnectionErrorKind,
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "ConnectionError";
  }
}

const BLOCKED_MESSAGES: Readonly<Record<BlockedHost["reason"], string>> = {
  unresolved: "That host name couldn't be found.",
  blocked: "QueryCast can't connect to that address.",
  private: "This server doesn't allow connections to private network addresses. Use the database's public address.",
};

export const blockedHostError = (error: BlockedHost) => new ConnectionError("blocked_host", BLOCKED_MESSAGES[error.reason]);

/** For the person connecting it, who sees every message. */
export function setupStatus(kind: ConnectionErrorKind): ContentfulStatusCode {
  switch (kind) {
    case "not_found":
      return 404;
    case "no_access":
      return 403;
    case "busy":
      return 429;
    case "invalid_query":
    case "too_large":
      return 400;
    default:
      return 502;
  }
}

/** A backend's answers for a chart. `label` names the database in the log. */
export const connectionErrors = (label: string): Pick<LiveBackend, "brokenReason" | "errorResponse"> => ({
  brokenReason: (error) => (error instanceof ConnectionError && (error.kind === "no_access" || error.kind === "not_found") ? error.kind : null),

  errorResponse(error, fail, log, context) {
    if (!(error instanceof ConnectionError)) return null;
    log.warn(`${label} ${context} failed (${error.kind}): ${error.detail ?? error.message}`);
    switch (error.kind) {
      case "auth_failed":
      case "unavailable":
      case "blocked_host":
      case "ssl":
      case "version":
        return fail(409, "auth_required", error.message, SOURCE_UNAVAILABLE);
      case "no_access":
      case "not_found":
        return fail(error.kind === "not_found" ? 404 : 403, "no_access", error.message, "This data source is currently unavailable.");
      case "timeout":
        return fail(400, "timeout", error.message, "This visualization took too long to load. Try narrowing your filters.");
      case "busy":
        return fail(429, "rate_limited", error.message, "This data source is temporarily busy. Try again in a moment.", 5);
      case "cancelled":
        return fail(404, "job_not_found", "The query was cancelled. Please try again.", "The query was cancelled. Please try again.");
      case "too_large":
        return fail(400, "invalid_spec", error.message, "This visualization is too large to show. Try narrowing your filters.");
      case "invalid_query":
        return fail(400, "invalid_spec", error.message, "This visualization couldn't be loaded.");
      case "unreachable":
        return fail(502, "timeout", error.message, "This data source is temporarily unavailable. Try again in a moment.");
      default:
        return fail(502, "timeout", error.message, "This visualization couldn't be loaded. Try again.");
    }
  },
});
