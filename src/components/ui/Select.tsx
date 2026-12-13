import type { ReactNode } from "react";
import * as S from "@ui-sdk/react/select";
import { cn } from "cn";
import { Icon } from "./Icon";
import { ListContent, ListOptions, listRootProps, type ListOption } from "./ListPopover";

type Props<T extends string> = {
  value: T | null | undefined;
  onChange: (value: T) => void;
  options: ListOption<T>[];
  placeholder?: string;
  searchable?: boolean;
  searchPlaceholder?: string;
  disabled?: boolean;
  ariaLabel: string;
  className?: string;
  width?: number | "anchor";
  renderValue?: (option: ListOption<T>) => ReactNode;
  /** `compact` tightens the trigger for narrow inline slots, like a metric's aggregation. */
  size?: "md" | "compact";
  invalid?: boolean;
};

export function Select<T extends string>({
  value,
  onChange,
  options,
  placeholder = "Select…",
  searchable,
  searchPlaceholder,
  disabled,
  ariaLabel,
  className,
  width,
  renderValue,
  size = "md",
  invalid,
}: Props<T>) {
  const selected = options.find((o) => o.value === value);
  return (
    <S.Select<T>
      {...listRootProps(options)}
      value={value ?? null}
      onValueChange={(v) => {
        if (v !== null) onChange(v);
      }}
      disabled={disabled}
      items={options.map((o) => ({ value: o.value, label: o.label, disabled: o.disabled }))}
    >
      <S.SelectTrigger
        aria-label={ariaLabel}
        aria-invalid={invalid || undefined}
        className={cn(
          "flex h-7 min-w-0 items-center rounded-md border border-input bg-background text-left text-[13px] transition-colors hover:border-ghost-foreground disabled:cursor-default disabled:bg-canvas disabled:text-subtle-foreground data-open:border-primary-border data-open:ring-2 data-open:ring-primary-soft data-open:hover:border-primary-border aria-invalid:border-invalid-border!",
          size === "compact" ? "gap-0.5 px-1.5" : "gap-2 px-2",
          className,
        )}
      >
        {selected ? (
          renderValue ? (
            renderValue(selected)
          ) : (
            <>
              {selected.icon && <span className="flex shrink-0 items-center">{selected.icon}</span>}
              <span className="min-w-0 flex-1 truncate text-control-foreground">{selected.label}</span>
            </>
          )
        ) : (
          <span className="min-w-0 flex-1 truncate text-subtle-foreground">{placeholder}</span>
        )}
        <Icon name="chevronDown" size={14} className="shrink-0 text-subtle-foreground" />
      </S.SelectTrigger>
      <ListContent width={width}>
        <ListOptions options={options} searchable={searchable} searchPlaceholder={searchPlaceholder} />
      </ListContent>
    </S.Select>
  );
}
