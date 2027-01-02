import type { ReactNode } from "react";
import { cn } from "cn";
import { Toast, ToastAction, ToastClose, ToastDescription, ToastRegion, ToastTitle, type ToastType } from "@ui-sdk/react/toast";
import { shortcutKeys } from "../../ui/shortcuts";
import type { ToastLook } from "../../ui/toasts";
import { buttonVariants, iconButtonVariants } from "./Button";
import { Icon, type IconName } from "./Icon";
import { POPUP_SURFACE } from "./Popover";
import { Spinner } from "./Spinner";

const ICONS: Partial<Record<ToastType, { name: IconName; className: string }>> = {
  success: { name: "check", className: "text-emerald-600" },
  warning: { name: "warning", className: "text-amber-600" },
  error: { name: "warning", className: "text-destructive" },
};

// The stack grows upwards from the corner: behind the newest toast, each one peeks out a little, and spreads out on hover.
const STACK = [
  "absolute right-0 bottom-0 z-[calc(100-var(--toast-index))] w-full origin-bottom",
  "[--gap:0.5rem] [--peek:0.5rem] [--scale:calc(max(0,1-(var(--toast-index)*0.05)))] [--y:calc((var(--toast-index)*var(--peek)*-1)-((1-var(--scale))*var(--toast-front-height)))]",
  "h-(--toast-front-height) data-front:h-(--toast-height) [transform:translate(var(--toast-swipe-x,0px),calc(var(--y)+var(--toast-swipe-y,0px)))_scale(var(--scale))]",
  "data-expanded:h-(--toast-height) data-expanded:[--scale:1] data-expanded:[--y:calc((var(--toast-offset,0px)+var(--toast-index)*var(--gap))*-1)]",
  "after:absolute after:inset-x-0 after:top-full after:h-[calc(var(--gap)+1px)] after:content-['']",
  "transition-[transform,opacity,height] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] data-swiping:transition-none data-starting-style:opacity-0 data-ending-style:opacity-0 data-starting-style:[--y:100%] motion-reduce:transition-none",
];

/** Shows what `toast()` is asked for, from anywhere. Place it once on a page. */
export function Toaster() {
  return (
    <ToastRegion
      shortcut={shortcutKeys("notifications")}
      data-no-shortcuts
      className="pointer-events-none fixed inset-x-3 top-auto bottom-14 z-50 m-0 w-auto overflow-visible border-0 bg-transparent p-0 outline-none sm:left-auto sm:w-96"
    >
      {(toast) => {
        const { icon: named, pending }: ToastLook = toast.data ?? {};
        const icon = named ? { name: named, className: "text-primary" } : ICONS[toast.type];
        const label = (text: ReactNode) => (state: { pending: boolean }) =>
          state.pending ? (
            <>
              <Spinner size={12} className="shrink-0" />
              {pending ?? text}
            </>
          ) : (
            text
          );
        return (
          <Toast
            className={cn(POPUP_SURFACE, "pointer-events-auto overflow-visible outline-none focus-visible:ring-2 focus-visible:ring-ring", STACK)}
          >
            <div className="flex h-full items-start gap-2 overflow-hidden py-2 pr-2 pl-3">
              {icon && <Icon name={icon.name} size={16} className={`mt-1.5 shrink-0 ${icon.className}`} />}
              <div className="min-w-0 flex-1 py-1">
                <ToastTitle className="font-medium break-words" />
                <ToastDescription className="mt-0.5 text-xs break-words text-muted-foreground" />
                {(toast.action || toast.cancel) && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {toast.action && <ToastAction className={buttonVariants({ variant: toast.cancel ? "primary" : "secondary" })}>{label(toast.action.label)}</ToastAction>}
                    {toast.cancel && (
                      <ToastClose action={toast.cancel.onCancel} className={buttonVariants({ variant: "secondary" })}>
                        {label(toast.cancel.label)}
                      </ToastClose>
                    )}
                  </div>
                )}
              </div>
              {toast.dismissible !== false && (
                <ToastClose aria-label="Dismiss" title="Dismiss" className={`${iconButtonVariants()} shrink-0`}>
                  <Icon name="x" size={14} />
                </ToastClose>
              )}
            </div>
          </Toast>
        );
      }}
    </ToastRegion>
  );
}
