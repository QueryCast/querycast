import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { canvasWidgets, resolvePage } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import type { Page } from "../../document/types";
import { useUiStore } from "../../ui/store";
import { ReportColumn } from "../ReportColumn";
import { IconButton } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Icon, type IconName } from "../ui/Icon";
import { focusAfterDialog } from "../ui/Popover";

export type PageTabsPlacement = "bottom" | "top" | "left";

type TabMenuState = { pageId: string; x: number; y: number };
type PageMenuItem = { id: string; label: string; icon: IconName; disabled?: boolean; title?: string; onSelect: () => void };

// Arrows move focus between tabs and Enter or Space opens one, so arrowing past a page doesn't load its charts.
function moveTabFocus(e: React.KeyboardEvent<HTMLElement>, vertical: boolean) {
  const [back, forward] = vertical ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
  if (e.key !== back && e.key !== forward && e.key !== "Home" && e.key !== "End") return;
  const tabs = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
  const i = tabs.indexOf(document.activeElement as HTMLElement);
  if (i < 0) return;
  e.preventDefault();
  const next = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : (i + (e.key === forward ? 1 : -1) + tabs.length) % tabs.length;
  tabs[next]?.focus();
}

const TAB_ACTIVE = "bg-[color-mix(in_srgb,var(--qc-text)_9%,transparent)] text-[var(--qc-text)]";
const TAB_IDLE = "text-[var(--qc-muted)] hover:bg-[color-mix(in_srgb,var(--qc-text)_5%,transparent)] hover:text-[var(--qc-text)]";

export function PageTabs({ placement = "bottom", trailing }: { placement?: PageTabsPlacement; trailing?: ReactNode }) {
  const pages = useDocumentStore((s) => s.report.pages);
  const activeId = useUiStore((s) => s.activePageId);
  const editing = useUiStore((s) => s.mode === "edit");
  const active = resolvePage(pages, activeId);
  const setActivePage = useUiStore((s) => s.setActivePage);
  const addPage = useDocumentStore((s) => s.addPage);
  const removePage = useDocumentStore((s) => s.removePage);
  const setPageHidden = useDocumentStore((s) => s.setPageHidden);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Page | null>(null);
  const [menu, setMenu] = useState<TabMenuState | null>(null);

  const visibleCount = pages.filter((p) => !p.hidden).length;
  const shownPages = editing ? pages : pages.filter((p) => !p.hidden);

  const remove = (page: Page) => {
    const i = pages.findIndex((p) => p.id === page.id);
    const next = pages[i + 1] ?? pages[i - 1];
    removePage(page.id);
    if (page.id === active.id && next) setActivePage(next.id);
  };

  const closeMenu = () => setMenu(null);

  const showTabs = editing || shownPages.length > 1;
  if (!showTabs && !trailing) return null;

  if (!editing && placement === "left") {
    return (
      <nav
        aria-label="Pages"
        data-page-nav="left"
        className="flex w-52 shrink-0 flex-col overflow-y-auto border-r border-[var(--qc-border)] bg-[var(--qc-surface)] px-2.5 py-3"
      >
        <div className="mb-1.5 px-2.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--qc-muted)]">Pages</div>
        <div role="tablist" aria-label="Pages" aria-orientation="vertical" className="flex flex-col gap-0.5" onKeyDown={(e) => moveTabFocus(e, true)}>
          {shownPages.map((p) => {
            const isActive = p.id === active.id;
            return (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                onClick={() => setActivePage(p.id)}
                className={`flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-[13px] transition-colors ${isActive ? `${TAB_ACTIVE} font-medium` : TAB_IDLE}`}
              >
                <span
                  aria-hidden="true"
                  className={`h-3.5 w-0.5 shrink-0 rounded-full transition-opacity ${isActive ? "bg-[var(--qc-accent)] opacity-100" : "opacity-0"}`}
                />
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
              </button>
            );
          })}
        </div>
      </nav>
    );
  }

  const menuPage = menu ? pages.find((p) => p.id === menu.pageId) : undefined;
  const menuItems: PageMenuItem[] = menuPage
    ? [
        {
          id: "rename",
          label: "Rename",
          icon: "edit",
          onSelect: () => setRenaming(menuPage.id),
        },
        menuPage.hidden
          ? {
              id: "show",
              label: "Show page",
              icon: "eye",
              onSelect: () => setPageHidden(menuPage.id, false),
            }
          : {
              id: "hide",
              label: "Hide page in view mode",
              icon: "eyeOff",
              disabled: visibleCount <= 1,
              title: visibleCount <= 1 ? "At least one page must stay visible" : undefined,
              onSelect: () => setPageHidden(menuPage.id, true),
            },
        ...(pages.length > 1
          ? [
              {
                id: "delete",
                label: "Delete page",
                icon: "trash" as const,
                // Report controls stored on the page survive its deletion, so only canvas widgets need confirming.
                onSelect: () => (canvasWidgets(menuPage).length > 0 ? setConfirming(menuPage) : remove(menuPage)),
              },
            ]
          : []),
      ]
    : [];

  const borderClass = placement === "top" ? "border-b" : "border-t";
  const barClass = showTabs ? `${borderClass} border-[var(--qc-border)] bg-[var(--qc-surface)]` : "bg-[var(--qc-bg)]";

  return (
    <nav
      aria-label="Pages"
      data-page-nav={placement}
      className={`h-9 shrink-0 overflow-x-auto pointer-coarse:h-11 ${barClass}`}
    >
      <ReportColumn className="h-full gap-0.5">
        {showTabs && (
          <div role="tablist" aria-label="Pages" className={`flex h-full items-center gap-0.5 ${trailing ? "min-w-16 overflow-x-auto" : ""}`} onKeyDown={(e) => moveTabFocus(e, false)}>
            {shownPages.map((p) => (
              <Tab
                key={p.id}
                page={p}
                editing={editing}
                active={p.id === active.id}
                renaming={editing && renaming === p.id}
                canDelete={editing && pages.length > 1}
                onSelect={() => setActivePage(p.id)}
                onStartRename={editing ? () => setRenaming(p.id) : undefined}
                onEndRename={() => setRenaming(null)}
                onDelete={() => (canvasWidgets(p).length > 0 ? setConfirming(p) : remove(p))}
                onOpenMenu={editing ? (x, y) => setMenu({ pageId: p.id, x, y }) : undefined}
              />
            ))}
          </div>
        )}
        {editing && (
          <IconButton label="Add page" tone="report" size="sm" onClick={() => setActivePage(addPage())}>
            <Icon name="plus" size={14} />
          </IconButton>
        )}
        {trailing && <div className="ml-auto flex shrink-0 items-center gap-2 pl-2 text-xs md:gap-3 md:pl-3">{trailing}</div>}
      </ReportColumn>
      {editing && menu && menuPage && (
        <PageTabMenu x={menu.x} y={menu.y} items={menuItems} onClose={closeMenu} />
      )}
      {confirming && (
        <ConfirmDialog
          title="Delete page"
          confirmLabel="Delete"
          busyLabel="Deleting…"
          busy={false}
          onConfirm={() => {
            remove(confirming);
            setConfirming(null);
          }}
          onCancel={() => setConfirming(null)}
        >
          <span className="font-medium text-zinc-900">{confirming.name}</span> and its{" "}
          {canvasWidgets(confirming).length === 1 ? "widget" : `${canvasWidgets(confirming).length} widgets`} will be deleted. You can undo this.
        </ConfirmDialog>
      )}
    </nav>
  );
}

function Tab({
  page,
  editing,
  active,
  renaming,
  canDelete,
  onSelect,
  onStartRename,
  onEndRename,
  onDelete,
  onOpenMenu,
}: {
  page: Page;
  editing: boolean;
  active: boolean;
  renaming: boolean;
  canDelete: boolean;
  onSelect: () => void;
  onStartRename?: () => void;
  onEndRename: () => void;
  onDelete: () => void;
  onOpenMenu?: (x: number, y: number) => void;
}) {
  const rename = useDocumentStore((s) => s.renamePage);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (renaming) inputRef.current?.select();
  }, [renaming]);

  const base = `group flex h-6 shrink-0 items-center rounded-md pointer-coarse:h-9 pl-2.5 ${canDelete && !renaming ? "pr-1" : "pr-2.5"} text-[13px] transition-colors`;
  if (renaming) {
    return (
      <div className={`${base} bg-[var(--qc-bg)] ring-2 ring-[var(--qc-accent)]`}>
        <input
          ref={inputRef}
          autoFocus
          value={page.name}
          onChange={(e) => rename(page.id, e.target.value)}
          onBlur={() => {
            if (!page.name.trim()) rename(page.id, "Page");
            onEndRename();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
            e.stopPropagation();
          }}
          aria-label="Page name"
          className="h-6 w-28 bg-transparent text-[13px] font-medium text-[var(--qc-text)] outline-none"
        />
      </div>
    );
  }
  return (
    <div
      data-page-hidden={page.hidden ? "true" : undefined}
      onContextMenu={
        onOpenMenu
          ? (e) => {
              e.preventDefault();
              onOpenMenu(e.clientX, e.currentTarget.getBoundingClientRect().top - 4);
            }
          : undefined
      }
      className={`${base} ${active ? TAB_ACTIVE : TAB_IDLE}`}
    >
      <button
        type="button"
        role="tab"
        aria-selected={active}
        tabIndex={active ? 0 : -1}
        onClick={onSelect}
        onDoubleClick={onStartRename}
        onKeyDown={(e) => {
          if (e.key === "F2") onStartRename?.();
        }}
        title={
          onStartRename
            ? page.hidden
              ? "Hidden in view mode. Double-click to rename"
              : "Double-click to rename"
            : undefined
        }
        className={`inline-flex max-w-40 items-center gap-1.5 self-stretch ${active ? "font-medium" : ""} ${page.hidden ? "opacity-75" : ""}`}
      >
        {editing && page.hidden && (
          <Icon name="eyeOff" size={12} className="shrink-0 opacity-75" />
        )}
        <span className="truncate">{page.name}</span>
      </button>
      {editing && onOpenMenu && (
        <button
          type="button"
          tabIndex={active ? 0 : -1}
          aria-label={`Page options for ${page.name}`}
          title="Page options"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            onOpenMenu(r.left, r.top - 4);
          }}
          className="flex h-4 w-0 items-center justify-center overflow-hidden rounded text-[var(--qc-muted)] opacity-0 transition-all hover:bg-[color-mix(in_srgb,var(--qc-text)_12%,transparent)] hover:text-[var(--qc-text)] focus-visible:ml-1 focus-visible:w-4 focus-visible:opacity-100 group-hover:ml-1 group-hover:w-4 group-hover:opacity-100"
        >
          <Icon name="more" size={11} />
        </button>
      )}
      {canDelete && (
        <button
          type="button"
          tabIndex={active ? 0 : -1}
          aria-label={`Delete ${page.name}`}
          title="Delete page"
          onClick={onDelete}
          className="ml-1 flex size-4 items-center justify-center rounded text-[var(--qc-muted)] opacity-0 transition-opacity hover:bg-[color-mix(in_srgb,var(--qc-text)_12%,transparent)] hover:text-[var(--qc-text)] focus-visible:opacity-100 group-hover:opacity-100"
        >
          <Icon name="x" size={11} />
        </button>
      )}
    </div>
  );
}

const MENU_MARGIN = 8;

function PageTabMenu({ x, y, items, onClose }: { x: number; y: number; items: PageMenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  // Captured before the menu takes focus: a dialog opened from the menu gives focus back here, as the menu item is gone.
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const preferredTop = y - height > MENU_MARGIN ? y - height : y;
    setPos({
      left: Math.max(MENU_MARGIN, Math.min(x, window.innerWidth - width - MENU_MARGIN)),
      top: Math.max(MENU_MARGIN, Math.min(preferredTop, window.innerHeight - height - MENU_MARGIN)),
    });
    el.querySelector<HTMLElement>("[role=menuitem]:not([disabled])")?.focus({ preventScroll: true });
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
    const nodes = [...(ref.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not([disabled])") ?? [])];
    if (nodes.length === 0) return;
    const i = nodes.indexOf(document.activeElement as HTMLElement);
    nodes[(i + step + nodes.length) % nodes.length]?.focus();
  };

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label="Page actions"
      data-no-shortcuts
      data-testid="page-tab-menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "ArrowDown") move(e, 1);
        else if (e.key === "ArrowUp") move(e, -1);
      }}
      className="fixed z-50 min-w-44 max-w-[calc(100vw-16px)] rounded-lg border border-zinc-200 bg-white p-1 text-[13px] text-zinc-800 shadow-lg"
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          disabled={item.disabled}
          title={item.title}
          onClick={() => {
            if (item.disabled) return;
            onClose();
            item.onSelect();
          }}
          className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left outline-none hover:bg-zinc-100 focus-visible:bg-zinc-100 disabled:pointer-events-none disabled:opacity-45"
        >
          <Icon name={item.icon} size={14} className="shrink-0 text-zinc-500" />
          <span className="min-w-0 flex-1 truncate">{item.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
