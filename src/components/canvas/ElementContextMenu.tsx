import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "../ui/Icon";
import { focusAfterDialog } from "../ui/Popover";

export type ElementMenuItem =
  | {
      kind?: "item";
      id: string;
      label: string;
      icon: IconName;
      shortcut?: string;
      disabled?: boolean;
      title?: string;
      danger?: boolean;
      onSelect: () => void;
    }
  | { kind: "separator"; id: string };

const MARGIN = 8;

// Esc is swallowed so it does not also deselect the widget. `container` keeps a menu opened from a modal dialog inside it.
export function ElementContextMenu({
  x,
  y,
  items,
  onClose,
  ariaLabel = "Chart element actions",
  testId = "element-menu",
  container,
  returnFocus = false,
}: {
  x: number;
  y: number;
  items: ElementMenuItem[];
  onClose: () => void;
  ariaLabel?: string;
  testId?: string;
  container?: Element;
  /** Restore focus to the trigger that opened the menu (used for button-opened menus, never right-click canvas menus). */
  returnFocus?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  // Captured before the menu takes focus. A dialog opened from the menu gives focus back here, as the menu item is gone.
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));

  // A keyboard user who closes the menu, or picks an item that doesn't move focus, lands back where they opened it.
  useEffect(
    () => () => {
      const focus = document.activeElement;
      if (returnFocus && opener?.isConnected && (focus === null || focus === document.body)) opener.focus({ preventScroll: true });
    },
    [opener, returnFocus],
  );

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      left: Math.max(MARGIN, Math.min(x, window.innerWidth - width - MARGIN)),
      top: Math.max(MARGIN, Math.min(y, window.innerHeight - height - MARGIN)),
    });
    el.querySelector<HTMLElement>('[role=menuitem]:not([disabled]):not([aria-disabled="true"])')?.focus({ preventScroll: true });
  }, [x, y, items.length]);

  useEffect(() => {
    // Focus moving elsewhere, as into the command palette, closes the menu like a press elsewhere does.
    const onOutside = (e: Event) => {
      if (ref.current?.contains(e.target as Node)) return;
      if (e.type === "focusin") focusAfterDialog(opener, e.target);
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("mousedown", onOutside, true);
    document.addEventListener("contextmenu", onOutside, true);
    document.addEventListener("focusin", onOutside);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    window.addEventListener("scroll", onClose, true);
    return () => {
      document.removeEventListener("mousedown", onOutside, true);
      document.removeEventListener("contextmenu", onOutside, true);
      document.removeEventListener("focusin", onOutside);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("scroll", onClose, true);
    };
  }, [onClose, opener]);

  const move = (e: React.KeyboardEvent, step: number) => {
    e.preventDefault();
    const nodes = [...(ref.current?.querySelectorAll<HTMLElement>('[role=menuitem]:not([disabled]):not([aria-disabled="true"])') ?? [])];
    if (nodes.length === 0) return;
    const i = nodes.indexOf(document.activeElement as HTMLElement);
    nodes[(i + step + nodes.length) % nodes.length]?.focus();
  };

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={ariaLabel}
      data-no-shortcuts
      data-testid={testId}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      onMouseDown={(e) => e.stopPropagation()} // React events bubble through the portal into the widget cell
      onKeyDown={(e) => {
        if (e.key === "ArrowDown") move(e, 1);
        else if (e.key === "ArrowUp") move(e, -1);
        else if (e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      className="fixed z-50 max-h-[calc(100vh-16px)] min-w-48 max-w-[calc(100vw-16px)] overflow-y-auto rounded-lg border border-zinc-200 bg-white p-1 text-[13px] text-zinc-800 shadow-lg lg:max-w-72"
    >
      {items.map((item) =>
        item.kind === "separator" ? (
          <div key={item.id} role="separator" className="my-1 h-px bg-zinc-100" />
        ) : (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            disabled={item.disabled}
            aria-disabled={item.disabled || undefined}
            title={item.title}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect();
            }}
            className={`flex h-7 w-full items-center gap-2 rounded-md px-2 text-left outline-none hover:bg-zinc-100 focus-visible:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent ${
              item.danger ? "text-red-600 hover:bg-red-50 focus-visible:bg-red-50" : ""
            }`}
          >
            <Icon name={item.icon} size={14} className={`shrink-0 ${item.danger ? "text-red-500" : "text-zinc-500"}`} />
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.shortcut && <span className="ml-3 shrink-0 text-[11px] text-zinc-400">{item.shortcut}</span>}
          </button>
        ),
      )}
    </div>,
    container ?? document.body,
  );
}
