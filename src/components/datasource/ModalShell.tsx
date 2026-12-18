import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { isComposing } from "../../ui/shortcuts";
import { takeFocusAfterDialog } from "../ui/Popover";

const TABBABLE = "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

export function ModalShell({ onClose, children, label, className = "max-w-5xl", liveEdits }: {
  onClose: () => void;
  children: ReactNode;
  label: string;
  className?: string;
  /** Its inputs edit the report directly, so Ctrl+Z undoes the report instead of the text. */
  liveEdits?: boolean;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A popup over the dialog marks the Escape that closes it as handled.
      if (e.key === "Escape" && !e.defaultPrevented && !isComposing(e)) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Focus inside the dialog so canvas shortcuts ignore its keys, and give focus back to the opener on close.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
    return () => {
      // StrictMode re-runs this effect without removing the dialog; moving focus then would undo an autoFocus inside it.
      if (dialog?.isConnected) return;
      const trigger = takeFocusAfterDialog();
      const to = opener?.isConnected ? opener : trigger;
      if (to?.isConnected) to.focus({ preventScroll: true });
    };
  }, [opener]);

  // Keep Tab inside the dialog. Popups portalled to the body bubble here through React, so only the dialog's own DOM counts.
  const trapTab = (e: ReactKeyboardEvent) => {
    const dialog = dialogRef.current;
    if (e.key !== "Tab" || !dialog || !(e.target instanceof Node) || !dialog.contains(e.target)) return;
    const tabbable = [...dialog.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => el.getClientRects().length > 0);
    const first = tabbable[0];
    const last = tabbable.at(-1);
    if (!first || !last) return;
    if (e.shiftKey && (e.target === first || e.target === dialog)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && e.target === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-zinc-900/30 p-2 backdrop-blur-[2px] sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-live-edits={liveEdits || undefined}
        tabIndex={-1}
        onKeyDown={trapTab}
        className={`flex max-h-full w-full flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white font-sans text-foreground shadow-2xl outline-none ${className}`}
      >
        {children}
      </div>
    </div>
  );
}
