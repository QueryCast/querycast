import type { CSSProperties, ReactNode } from "react";
import { Popover as PopoverRoot, PopoverContent } from "@ui-sdk/react/popover";
import { cn } from "cn";

type PopoverProps = {
  anchor: HTMLElement | null;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  /** The popup's accessible name. The anchor is not UI SDK's own trigger, so nothing names it otherwise. */
  label: string;
  align?: "start" | "end";
  width?: number | "anchor";
  minWidth?: number;
  maxHeight?: number;
  className?: string;
};

export const POPUP_SURFACE =
  "m-0 flex flex-col overflow-hidden rounded-lg font-sans border border-border bg-popover p-0 text-[13px] text-popover-foreground shadow-[0_8px_24px_-6px_rgba(24,24,27,0.18),0_2px_6px_-2px_rgba(24,24,27,0.08)]";

export function popupSize({ width = "anchor", minWidth = 160, maxHeight = 320 }: Pick<PopoverProps, "width" | "minWidth" | "maxHeight">): CSSProperties {
  return {
    width: width === "anchor" ? "var(--anchor-width)" : width,
    minWidth: `min(${minWidth}px, var(--available-width))`,
    maxWidth: "var(--available-width)",
    maxHeight: `min(${maxHeight}px, var(--available-height))`,
  };
}

/** Presses on the anchor are its own: its click toggles the popover, so they must not count as outside. */
export function pressedAnchor(anchor: HTMLElement | null, event: Event | undefined): boolean {
  const target = event?.target;
  return !!anchor && target instanceof Node && anchor.contains(target);
}

/** Gives focus back to a closing popup's anchor, unless a dialog has taken it since: it keeps focus until it closes. */
let afterDialog: HTMLElement | null = null;

export function returnFocus(to: HTMLElement | null | undefined) {
  if (!to) return;
  const dialog = document.activeElement?.closest('[aria-modal="true"]');
  if (!dialog || dialog.contains(to)) to.focus({ preventScroll: true });
  // A dialog opened over the popover keeps focus; it hands focus to this trigger when it closes, since its opener is gone.
  else afterDialog = to;
}

/** For a menu that closes because focus moved into a dialog: the dialog focuses `to` when it closes. */
export function focusAfterDialog(to: HTMLElement | null, focused: EventTarget | null) {
  const dialog = focused instanceof Element ? focused.closest('[aria-modal="true"]') : null;
  if (to && dialog && !dialog.contains(to)) afterDialog = to;
}

/** The trigger of a popover that closed under a dialog, for the dialog to focus when its own opener is gone. */
export function takeFocusAfterDialog(): HTMLElement | null {
  const to = afterDialog;
  afterDialog = null;
  return to;
}

// Renders in the browser's top layer, so scrolling side panels never clip it. `data-popover` marks it as a layer
// that DataMenu owns when it opens inside the data panel.
export function Popover({ anchor, open, onClose, children, label, align = "start", width, minWidth, maxHeight, className }: PopoverProps) {
  return (
    <PopoverRoot
      open={open}
      onOpenChange={(next, details) => {
        if (next) return;
        if (details.reason === "outside-press" && pressedAnchor(anchor, details.event)) {
          details.cancel();
          return;
        }
        onClose();
      }}
    >
      <PopoverContent
        anchor={anchor}
        align={align}
        side="bottom"
        sideOffset={4}
        collisionPadding={8}
        initialFocus="none"
        aria-label={label}
        data-popover=""
        style={popupSize({ width, minWidth, maxHeight })}
        className={cn(POPUP_SURFACE, "outline-none", className)}
      >
        {children}
      </PopoverContent>
    </PopoverRoot>
  );
}
