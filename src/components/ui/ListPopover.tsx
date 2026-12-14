import { useRef, type ComponentProps, type ReactNode } from "react";
import * as S from "@ui-sdk/react/select";
import { cn } from "cn";
import { Icon } from "./Icon";
import { POPUP_SURFACE, popupSize, pressedAnchor } from "./Popover";

export type ListOption<T extends string = string> = {
  value: T;
  label: string;
  icon?: ReactNode;
  hint?: ReactNode;
  /** Options with the same consecutive `group` render under one small heading. */
  group?: string;
  disabled?: boolean;
  title?: string;
};

type Props<T extends string> = {
  anchor: HTMLElement | null;
  open: boolean;
  onClose: () => void;
  options: ListOption<T>[];
  value?: T | null;
  onSelect: (value: T) => void;
  searchable?: boolean;
  searchPlaceholder?: string;
  width?: number | "anchor";
  minWidth?: number;
  maxHeight?: number;
  align?: "start" | "end";
  emptyText?: string;
  header?: ReactNode;
  footer?: ReactNode;
  /** Picking this option keeps the popover open (it has a follow-up in `footer`). */
  keepOpenOn?: T;
};

/** Root props shared with Select: outside presses reach the page, and search matches hints as well as labels. */
export function listRootProps<T extends string>(options: ListOption<T>[]) {
  const hints = new Map(options.map((o) => [o.value, typeof o.hint === "string" ? o.hint.toLowerCase() : ""]));
  return {
    modal: false,
    loop: true,
    filter: (item: { value: T; label: string }, query: string) => {
      const needle = query.trim().toLowerCase();
      return !needle || item.label.toLowerCase().includes(needle) || !!hints.get(item.value)?.includes(needle);
    },
  } as const;
}

// In place, a click on an option bubbles to a wrapping <label>, which clicks its trigger again and reopens the list.
export const listContainer = () => (typeof document === "undefined" ? undefined : document.body);

export function ListPopover<T extends string>({
  anchor,
  open,
  onClose,
  options,
  value,
  onSelect,
  searchable,
  searchPlaceholder,
  width = "anchor",
  minWidth,
  maxHeight,
  align = "start",
  emptyText,
  header,
  footer,
  keepOpenOn,
}: Props<T>) {
  const keepOpen = useRef(false);
  return (
    <S.Select<T>
      {...listRootProps(options)}
      open={open}
      onOpenChange={(next, details) => {
        if (next) return;
        if ((keepOpen.current && details.reason === "item-press") || (details.reason === "outside-press" && pressedAnchor(anchor, details.event))) {
          keepOpen.current = false;
          details.cancel();
          return;
        }
        onClose();
      }}
      value={value ?? null}
      onValueChange={(v) => {
        if (v === null) return;
        keepOpen.current = v === keepOpenOn;
        onSelect(v);
      }}
    >
      <ListContent anchor={anchor} align={align} width={width} minWidth={minWidth} maxHeight={maxHeight}>
        {header && <ListSlot>{header}</ListSlot>}
        <ListOptions options={options} searchable={searchable} searchPlaceholder={searchPlaceholder} emptyText={emptyText} />
        {footer && <ListSlot>{footer}</ListSlot>}
      </ListContent>
    </S.Select>
  );
}

// The list would treat Space, arrows and typing in a slot's input as its own keys, and hover would take focus.
function ListSlot({ children }: { children: ReactNode }) {
  return (
    <div data-list-slot="" onKeyDown={(e) => e.key !== "Escape" && e.key !== "Tab" && e.stopPropagation()}>
      {children}
    </div>
  );
}

export function ListContent({
  width,
  minWidth,
  maxHeight,
  className,
  ...props
}: ComponentProps<typeof S.SelectContent> & { width?: number | "anchor"; minWidth?: number; maxHeight?: number }) {
  return (
    <S.SelectContent
      container={listContainer()}
      side="bottom"
      sideOffset={4}
      collisionPadding={8}
      alignItemWithTrigger={false}
      style={popupSize({ width, minWidth, maxHeight })}
      className={cn(POPUP_SURFACE, "outline-none", className)}
      {...props}
    />
  );
}

function groupRuns<T extends string>(options: ListOption<T>[]) {
  const runs: { group?: string; options: ListOption<T>[] }[] = [];
  for (const o of options) {
    const last = runs[runs.length - 1];
    if (last && last.group === o.group) last.options.push(o);
    else runs.push({ group: o.group, options: [o] });
  }
  return runs;
}

export function ListOptions<T extends string>({
  options,
  searchable,
  searchPlaceholder = "Search…",
  emptyText = "No matches",
}: {
  options: ListOption<T>[];
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
}) {
  return (
    <>
      {searchable && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border-subtle px-2.5">
          <Icon name="search" size={14} className="text-subtle-foreground" />
          <S.SelectInput
            aria-label="Search"
            placeholder={searchPlaceholder}
            className="h-8 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-subtle-foreground"
          />
        </div>
      )}
      <S.SelectEmpty className="hidden px-2 py-3 text-center text-xs text-subtle-foreground data-[empty]:block">{emptyText}</S.SelectEmpty>
      <S.SelectList className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-1">
        {groupRuns(options).map((run, i) => {
          const items = run.options.map((o) => <ListItem key={o.value} option={o} />);
          return run.group === undefined ? (
            items
          ) : (
            <S.SelectGroup key={`${run.group}-${i}`} className="group/list-group [&:not(:has([role=option]:not([hidden])))]:hidden">
              <S.SelectGroupLabel className="px-2 pt-2 pb-1 text-[11px] font-medium tracking-wide text-subtle-foreground uppercase group-first/list-group:pt-1">
                {run.group}
              </S.SelectGroupLabel>
              {items}
            </S.SelectGroup>
          );
        })}
      </S.SelectList>
    </>
  );
}

function ListItem<T extends string>({ option: o }: { option: ListOption<T> }) {
  return (
    <S.SelectItem
      value={o.value}
      label={o.label}
      disabled={o.disabled}
      title={o.title}
      onPointerMove={(e) => {
        if (e.currentTarget.ownerDocument.activeElement?.closest("[data-list-slot]")) e.preventDefault();
      }}
      className="flex h-7 cursor-default items-center gap-2 rounded-md px-2 text-secondary-foreground outline-none select-none data-[highlighted]:bg-muted data-[highlighted]:text-foreground data-[disabled]:text-disabled-foreground"
    >
      {o.icon && <span className="flex shrink-0 items-center">{o.icon}</span>}
      <S.SelectItemText className={cn("min-w-0 truncate [&_mark]:bg-transparent [&_mark]:text-inherit", o.hint ? "max-w-[75%] shrink-0" : "flex-1")}>
        {o.label}
      </S.SelectItemText>
      {o.hint && (
        <span className="min-w-0 flex-1 truncate text-right text-xs text-subtle-foreground" title={typeof o.hint === "string" ? o.hint : undefined}>
          {o.hint}
        </span>
      )}
      <S.SelectItemIndicator className="flex shrink-0 items-center text-primary">
        <Icon name="check" size={14} />
      </S.SelectItemIndicator>
    </S.SelectItem>
  );
}
