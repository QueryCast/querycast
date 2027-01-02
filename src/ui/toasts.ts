import { toast } from "@ui-sdk/core/toast";
import type { IconName } from "../components/ui/Icon";
import type { AsyncOutcome } from "../hooks/useAsyncAction";

/** A toast's `data`: an icon other than its type's, and what its button says while it works. */
export type ToastLook = { icon?: IconName; pending?: string };

/** For something the person has to read or act on. Everything else leaves by itself. */
export const UNTIL_DISMISSED = { duration: Infinity } as const;

/** How a job ended, in place of how the one before it did. */
export const OUTCOME = "outcome";

export function toastOutcome(outcome: AsyncOutcome | null): void {
  if (!outcome) toast.dismiss(OUTCOME);
  else if (outcome.kind === "error") toast.error(outcome.message, { id: OUTCOME, ...UNTIL_DISMISSED });
  else toast.success(outcome.message, { id: OUTCOME });
}

/** Why something on the canvas didn't happen. */
export const toastCanvas = (message: string) => void toast.warning(message, { id: "canvas" });
