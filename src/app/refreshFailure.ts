import { isCredentialReason, reasonFix, reasonNotice } from "../data/refreshRules";
import type { BoundSourceFailure } from "../persistence/boundSources";
import { formatClockTime as clock } from "./formatTime";

export type FailureNotice = {
  text: string;
  action?: "reconnect" | "pick-again";
  area: "credentials" | "tab";
  lasting: boolean;
};

export type FailureViewer = {
  ownConnection: boolean;
  owner?: string;
};

const ASK = { reconnect: "reconnect", "pick-again": "pick it again", "pick-smaller-range": "pick a smaller range" } as const;

export function failureNotice(failure: BoundSourceFailure, viewer: FailureViewer, now: Date = new Date(), locale?: string): FailureNotice {
  if (failure.kind === "temporary") {
    const why = failure.reason && `${reasonNotice(failure.reason, { limitMb: failure.limitMb })}. `;
    const failedAt = `${why ?? ""}Last refresh failed at ${clock(new Date(failure.failedAt), now, locale)}`;
    if (failure.retryAfter === null) return { text: `${failedAt}. Use Refresh now to try again.`, area: "credentials", lasting: false };
    const retry = new Date(failure.retryAfter);
    const when = retry.getTime() > now.getTime() ? ` after ${clock(retry, now, locale)}` : "";
    return { text: `${failedAt}, will retry on the next view${when}`, area: "credentials", lasting: false };
  }
  const text = reasonNotice(failure.reason, { limitMb: failure.limitMb });
  const fix = reasonFix(failure.reason) ?? "reconnect";
  const area = isCredentialReason(failure.reason) ? "credentials" : "tab";
  if (!viewer.ownConnection) return { text: `${text} · Ask ${viewer.owner ?? "the connection's owner"} to ${ASK[fix]}`, area, lasting: true };
  return { text, action: fix === "reconnect" ? "reconnect" : "pick-again", area, lasting: true };
}
