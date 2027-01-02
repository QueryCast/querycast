import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { signOut as leave } from "../app/authClient";
import { accountEmail, deleteSignedInAccount, googleConnectOffered, openPlanUrl, workspaceManageUrl } from "../app/library";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { Button } from "./ui/Button";
import { AiConnectionsDialog } from "./AiConnectionsDialog";
import { GoogleConnectionDialog } from "./GoogleConnectionDialog";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { Icon } from "./ui/Icon";
import { Popover, returnFocus } from "./ui/Popover";
import { Spinner } from "./ui/Spinner";

const ITEM_CLASS =
  "flex h-8 w-full items-center gap-2 whitespace-nowrap rounded-md px-2 text-left text-sm text-zinc-700 transition-colors duration-200 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:bg-zinc-100 focus-visible:text-zinc-900 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60";
const DANGER_ITEM_CLASS =
  "flex h-8 w-full items-center gap-2 whitespace-nowrap rounded-md px-2 text-left text-sm text-red-600 transition-colors duration-200 hover:bg-red-50 hover:text-red-700 focus-visible:bg-red-50 focus-visible:text-red-700 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60";

export type AccountMenuProps = {
  showDeleteAccount?: boolean;
  compact?: boolean;
  report?: boolean;
};

export function AccountMenu({ showDeleteAccount = false, compact = false, report = false }: AccountMenuProps) {
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [googleOpen, setGoogleOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const email = accountEmail();
  const manageUrl = workspaceManageUrl();
  const menuRef = useRef<HTMLDivElement>(null);
  const signOut = useAsyncAction();
  const manage = useAsyncAction();
  const remove = useAsyncAction();
  const [leaving, setLeaving] = useState<"signout" | "delete" | "manage" | null>(null);
  const signingOut = signOut.running || leaving === "signout";
  const managing = manage.running || leaving === "manage";
  const deleting = remove.running || leaving === "delete";
  const busy = signingOut || managing || deleting;

  useEffect(() => {
    const reset = (event: PageTransitionEvent) => {
      if (event.persisted) setLeaving(null);
    };
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [open]);

  const close = () => {
    setOpen(false);
    returnFocus(anchor?.querySelector("button"));
  };

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(idx + 1) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  const signOutFailed = signOut.outcome?.kind === "error";
  const manageError = manage.outcome?.kind === "error" ? manage.outcome.message : null;
  const deleteError = remove.outcome?.kind === "error" ? remove.outcome.message : null;

  const avatarClass = report
    ? "bg-[color-mix(in_srgb,var(--qc-accent)_16%,transparent)] text-[var(--qc-accent)] ring-1 ring-inset ring-[color-mix(in_srgb,var(--qc-accent)_32%,transparent)]"
    : "bg-indigo-50 text-indigo-700 ring-1 ring-inset ring-indigo-200/80";

  return (
    <>
      <span ref={setAnchor} className={compact ? "inline-flex shrink-0" : "-mr-3 inline-flex min-w-0"}>
        <Button
          variant={report ? "report-ghost" : "ghost"}
          size={compact ? "icon" : "lg-sm"}
          active={open}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-busy={busy || undefined}
          aria-label={email ? `Account: ${email}` : "Account"}
          title={email ? `Signed in as ${email}` : "Account"}
          className={compact ? "shrink-0" : "min-w-0 max-w-[16rem]"}
          onClick={() => setOpen((prev) => !prev)}
        >
          {busy ? (
            <Spinner size={14} className={report ? "shrink-0" : "shrink-0 text-indigo-600"} />
          ) : (
            <span
              aria-hidden
              className={`flex shrink-0 items-center justify-center rounded-full text-[11px] font-semibold uppercase ${compact ? "size-6" : "size-5"} ${avatarClass}`}
            >
              {email?.[0] ?? "?"}
            </span>
          )}
          {!compact && (
            <>
              <span className="hidden truncate sm:inline">{email ?? "Account"}</span>
              <Icon name="chevronDown" size={14} className="shrink-0 text-zinc-400" />
            </>
          )}
        </Button>
      </span>
      <Popover label="Account" anchor={anchor} open={open} onClose={close} align="end" width={224}>
        <div ref={menuRef} role="menu" aria-label="Account" onKeyDown={onMenuKeyDown} className="flex flex-col p-1">
          {email && (
            <div className="px-2 pb-1.5 pt-1 text-xs text-zinc-500">
              Signed in as
              <span title={email} className="block truncate text-sm font-medium text-zinc-900">
                {email}
              </span>
            </div>
          )}
          {email && <div role="separator" className="my-1 border-t border-zinc-100" />}
          {googleConnectOffered() && (
            <button
              type="button"
              role="menuitem"
              className={ITEM_CLASS}
              disabled={busy}
              onClick={() => {
                setOpen(false);
                setGoogleOpen(true);
              }}
            >
              <Icon name="link" size={14} className="shrink-0 text-zinc-500" />
              Google connection…
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className={ITEM_CLASS}
            disabled={busy}
            onClick={() => {
              setOpen(false);
              setAiOpen(true);
            }}
          >
            <Icon name="sparkle" size={14} className="shrink-0 text-muted-foreground" />
            AI connections…
          </button>
          {manageUrl && (
            <button
              type="button"
              role="menuitem"
              className={ITEM_CLASS}
              disabled={busy}
              aria-busy={managing || undefined}
              onClick={() =>
                void manage.run(
                  async () => {
                    await openPlanUrl(manageUrl);
                    setLeaving("manage");
                  },
                  { formatError: (err) => (err instanceof Error ? err.message : "Could not open plan settings. Try again.") },
                )
              }
            >
              {managing ? (
                <Spinner size={14} className="shrink-0 text-indigo-600" />
              ) : (
                <Icon name={manageError ? "warning" : "sliders"} size={14} className={`shrink-0 ${manageError ? "text-red-600" : "text-zinc-500"}`} />
              )}
              {managing ? "Opening…" : "Manage plan"}
            </button>
          )}
          {manageError && (
            <p role="alert" className="px-2 py-1 text-xs text-red-600">
              {manageError}
            </p>
          )}
          <button
            type="button"
            role="menuitem"
            className={ITEM_CLASS}
            disabled={busy}
            aria-busy={signingOut || undefined}
            onClick={() =>
              void signOut.run(
                async () => {
                  await leave();
                  setLeaving("signout");
                },
                { formatError: () => "Couldn't sign out. Try again." },
              )
            }
          >
            {signingOut ? (
              <Spinner size={14} className="shrink-0 text-indigo-600" />
            ) : (
              <Icon name={signOutFailed ? "warning" : "logOut"} size={14} className={`shrink-0 ${signOutFailed ? "text-red-600" : "text-zinc-500"}`} />
            )}
            {signingOut ? "Signing out…" : signOutFailed ? "Sign out failed, retry" : "Sign out"}
          </button>
          {showDeleteAccount && (
            <>
              <div role="separator" className="my-1 border-t border-zinc-100" />
              <button
                type="button"
                role="menuitem"
                className={DANGER_ITEM_CLASS}
                disabled={busy}
                onClick={() => {
                  setOpen(false);
                  remove.clearOutcome();
                  setConfirming(true);
                }}
              >
                <Icon name="trash" size={14} className="shrink-0" />
                Delete account…
              </button>
            </>
          )}
        </div>
      </Popover>

      {aiOpen && <AiConnectionsDialog onClose={() => setAiOpen(false)} />}
      {googleOpen && <GoogleConnectionDialog onClose={() => setGoogleOpen(false)} />}

      {showDeleteAccount && confirming && (
        <ConfirmDialog
          title="Delete account"
          confirmLabel="Delete account"
          busyLabel={leaving === "delete" ? "Signing out…" : "Deleting…"}
          busy={deleting}
          error={deleteError}
          onCancel={() => setConfirming(false)}
          onConfirm={() =>
            void remove.run(
              async () => {
                await deleteSignedInAccount();
                setLeaving("delete");
              },
              { formatError: (err) => (err instanceof Error ? err.message : "Couldn't delete your account. Try again.") },
            )
          }
        >
          Delete your account{email ? <> <span className="font-medium text-zinc-900">{email}</span></> : null}? Your workspace, its reports and stored data,
          and every share link to them are removed. This cannot be undone.
        </ConfirmDialog>
      )}
    </>
  );
}
