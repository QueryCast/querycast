import { toast } from "@ui-sdk/core/toast";
import type { IconName } from "../components/ui/Icon";
import type { AsyncOutcome } from "../hooks/useAsyncAction";

/** A toast's `data`: an icon other than its type's, and what its button says while it works. */
export type ToastLook = { icon?: IconName; pending?: string };

/** Time to read it, or to press its button. Then it leaves by itself. */
export const UNHURRIED = { duration: 10_000 } as const;

/** Only for what is still so, or still waits for an answer. Whoever shows it takes it away once that is settled. */
export const UNTIL_SETTLED = { duration: Infinity } as const;

/** How a job ended, in place of how the one before it did, its button and details included. */
export const OUTCOME = { id: "outcome", action: undefined, description: undefined } as const;

export function toastOutcome(outcome: AsyncOutcome | null): void {
  if (!outcome) toast.dismiss(OUTCOME.id);
  else if (outcome.kind === "error") toast.error(outcome.message, { ...OUTCOME, ...UNHURRIED });
  else toast.success(outcome.message, OUTCOME);
}

/** Why something on the canvas didn't happen. */
export const toastCanvas = (message: string) => void toast.warning(message, { id: "canvas" });
