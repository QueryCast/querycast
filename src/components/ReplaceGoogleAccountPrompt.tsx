import { useEffect } from "react";
import { discardGoogleReplacement, replaceGoogleAccount, setReplaceAccountConfirm } from "../app/googleConnection";
import { googleConnectionDeps, serverConfig } from "../app/library";
import { askToReplaceAccount, useReplaceAccountPrompt } from "../app/replaceGoogleAccount";
import { useBigQueryBindings } from "../app/bigqueryBindings";
import { useBoundSources } from "../app/sheetBindings";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { ConfirmDialog } from "./ui/ConfirmDialog";

const sources = (n: number) => `${n} ${n === 1 ? "data source" : "data sources"}`;

// Mounted once per page (library, editor); while mounted it is what `connectGoogle` asks.
export function ReplaceGoogleAccountPrompt() {
  const request = useReplaceAccountPrompt((s) => s.request);
  const settle = useReplaceAccountPrompt((s) => s.settle);
  const replace = useAsyncAction({ successMs: 0 });

  useEffect(() => {
    setReplaceAccountConfirm(askToReplaceAccount);
    return () => setReplaceAccountConfirm(null);
  }, []);

  if (!request || !settle) return null;
  const shared = serverConfig()?.auth !== "accounts";
  const previous = request.previousEmail || "the connected account";

  const confirm = () => {
    void replace.run(
      async () => {
        const result = await replaceGoogleAccount(googleConnectionDeps());
        const at = new Date().toISOString();
        useBoundSources.getState().markAccountReplaced(at);
        useBigQueryBindings.getState().markAccountReplaced(at);
        replace.clearOutcome();
        settle(result);
      },
      { formatError: (err) => (err instanceof Error ? err.message : "Couldn't replace the Google account. Try again.") },
    );
  };
  const cancel = () => {
    replace.clearOutcome();
    // The server revokes and forgets the new sign-in; it expires on its own if this doesn't reach it.
    void discardGoogleReplacement(googleConnectionDeps()).catch(() => undefined);
    settle(null);
  };

  return (
    <ConfirmDialog
      title="Replace Google account?"
      confirmLabel={`Replace Google account (breaks ${sources(request.breaks)})`}
      busyLabel="Replacing…"
      busy={replace.running}
      error={replace.outcome?.kind === "error" ? replace.outcome.message : null}
      onConfirm={confirm}
      onCancel={cancel}
    >
      <span data-testid="replace-google-account">
        You signed in as <span className="font-medium text-zinc-900">{request.email || "another Google account"}</span>, not{" "}
        <span className="font-medium text-zinc-900">{previous}</span>. Replacing it revokes QueryCast's access to {previous}
        {request.breaks > 0 ? (
          <>
            {" "}and stops the <span className="font-medium text-zinc-900">{sources(request.breaks)}</span> it keeps up to date. They keep their last
            data until their sheets are picked again with the new account.
          </>
        ) : (
          ". No data sources use it."
        )}
        {shared && " Everyone on this server shares this connection."}
      </span>
    </ConfirmDialog>
  );
}
