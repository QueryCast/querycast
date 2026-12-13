import type { ReactNode } from "react";
import { ModalShell } from "../datasource/ModalShell";
import { Button } from "./Button";
import { Icon } from "./Icon";
import { Spinner } from "./Spinner";

export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  busyLabel,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  busyLabel: string;
  busy: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <ModalShell
      label={title}
      className="max-w-sm"
      onClose={() => {
        if (!busy) onCancel();
      }}
    >
      <div className="px-5 pb-4 pt-5">
        <h2 className="text-[15px] font-semibold text-zinc-900 text-balance">{title}</h2>
        <div className="mt-1.5 text-[13px] leading-5 text-zinc-600 text-pretty">{children}</div>
        {error && (
          <div role="alert" className="mt-3 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 px-2.5 py-2 text-[13px] text-red-800">
            <Icon name="warning" size={14} className="mt-0.5 shrink-0 text-red-600" />
            <span className="min-w-0 flex-1 break-words">{error}</span>
          </div>
        )}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-zinc-100 bg-zinc-50 px-5 py-3">
        <Button variant="secondary" size="lg" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button variant="danger" size="lg" onClick={onConfirm} disabled={busy} aria-busy={busy || undefined}>
          {busy ? (
            <>
              <Spinner size={12} className="shrink-0" /> {busyLabel}
            </>
          ) : (
            confirmLabel
          )}
        </Button>
      </div>
    </ModalShell>
  );
}
