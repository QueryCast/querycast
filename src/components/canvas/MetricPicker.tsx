import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { cn } from "cn";
import type { DataSource, DataWidget } from "../../document/types";
import {
  activeMetricKeys,
  availableMetrics,
  defaultMetricKeys,
  hasOptionalMetrics,
  isSingleMetricChart,
  maxShownMetrics,
  sameMetricKeys,
} from "../../query/optionalMetrics";
import { useUiStore } from "../../ui/store";
import { metricDisplayName } from "../../widgets/title";
import { IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Popover } from "../ui/Popover";

type Props = {
  widget: DataWidget;
  ds: DataSource | undefined;
  floating?: boolean;
  className?: string;
};

export function MetricPicker({ widget, ds, floating = false, className = "" }: Props) {
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const choice = useUiStore((s) => s.metricChoice[widget.id]);

  const close = () => {
    setOpen(false);
    anchor?.querySelector("button")?.focus({ preventScroll: true });
  };

  if (!hasOptionalMetrics(widget)) return null;

  const activeKeys = activeMetricKeys(widget, choice);
  const hasOverride = !sameMetricKeys(activeKeys, defaultMetricKeys(widget));

  return (
    <span ref={setAnchor} className={`inline-flex shrink-0 ${className}`}>
      <IconButton
        tone="report"
        size="sm"
        active={open}
        label="Choose metrics"
        aria-expanded={open}
        aria-haspopup="true"
        data-open={open || undefined}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        // oxlint-disable-next-line shadcn/no-restyle -- a chart overlay: revealed on widget hover, backed when floating, tinted with the report accent when overridden
        className={cn("qc-nodrag transition-[opacity,background-color,color]", !open && "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100", floating && !open && "bg-[var(--qc-surface)]/90", hasOverride && "text-[var(--qc-accent)] hover:text-[var(--qc-accent)]")}
      >
        <Icon name="sliders" size={14} />
      </IconButton>
      <Popover label="Choose metrics" anchor={anchor} open={open} onClose={close} align="end" width={248} minWidth={220} maxHeight={320}>
        <MetricPickerList
          widget={widget}
          ds={ds}
          activeKeys={activeKeys}
          hasOverride={hasOverride}
          onClose={close}
        />
      </Popover>
    </span>
  );
}

function MetricPickerList({
  widget,
  ds,
  activeKeys,
  hasOverride,
  onClose,
}: {
  widget: DataWidget;
  ds: DataSource | undefined;
  activeKeys: string[];
  hasOverride: boolean;
  onClose: () => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const single = isSingleMetricChart(widget);
  const max = maxShownMetrics(widget);
  const options = availableMetrics(widget);
  const fieldById = new Map((ds?.fields ?? []).map((f) => [f.id, f]));
  const activeSet = new Set(activeKeys);
  const atMin = !single && activeKeys.length <= 1;
  const atMax = !single && activeKeys.length >= max;

  useLayoutEffect(() => {
    const first =
      listRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)") ??
      listRef.current?.querySelector<HTMLButtonElement>("button");
    first?.focus({ preventScroll: true });
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Tab") {
      onClose();
      return;
    }
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    if (buttons.length === 0) return;
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      buttons[(currentIndex + 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      buttons[(currentIndex - 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      buttons[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      buttons[buttons.length - 1]?.focus();
    }
  };

  const handleToggle = (key: string) => {
    useUiStore.getState().toggleMetricChoice(widget.id, key);
    if (single) onClose();
  };

  const handleReset = () => {
    useUiStore.getState().resetMetricChoice(widget.id);
    if (single) onClose();
  };

  const footerNote = atMax
    ? `Maximum of ${max} metrics selected. Uncheck one to add another.`
    : atMin
      ? "At least one metric must stay shown."
      : null;

  return (
    <div data-no-shortcuts onKeyDown={onKeyDown} className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-zinc-100 px-2.5 text-xs">
        <span className="font-medium text-zinc-700">Metrics</span>
        <span className="flex items-center gap-2.5 text-zinc-400">
          {!single && <span className="tabular-nums">{activeKeys.length} / {max}</span>}
          {hasOverride && (
            <button
              type="button"
              onClick={handleReset}
              className="font-medium text-indigo-600 hover:text-indigo-500"
            >
              Reset
            </button>
          )}
        </span>
      </div>
      <div
        ref={listRef}
        role={single ? "radiogroup" : "group"}
        aria-label="Choose metrics"
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-1"
      >
        {options.map(({ key, metric }) => {
          const field = metric.fieldId === "*" ? null : (fieldById.get(metric.fieldId) ?? null);
          const label = metricDisplayName(metric, field);
          const checked = activeSet.has(key);
          const disabledReason = single
            ? undefined
            : checked && atMin
              ? "At least one metric must stay shown"
              : !checked && atMax
                ? `At most ${max} metrics can be shown`
                : undefined;
          const disabled = disabledReason !== undefined;
          return (
            <button
              key={key}
              type="button"
              role={single ? "radio" : "checkbox"}
              aria-checked={checked}
              disabled={disabled}
              title={disabledReason ?? label}
              onClick={() => handleToggle(key)}
              className={`flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors ${
                disabled
                  ? "cursor-not-allowed text-zinc-400"
                  : "text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900"
              }`}
            >
              {single ? <RadioDot checked={checked} /> : <Checkbox checked={checked} disabled={disabled} />}
              <span className="min-w-0 flex-1 truncate">{label}</span>
            </button>
          );
        })}
      </div>
      {footerNote && (
        <div className="shrink-0 border-t border-zinc-100 px-2.5 py-1.5 text-[11px] leading-snug text-zinc-500">
          {footerNote}
        </div>
      )}
    </div>
  );
}

function Checkbox({ checked, disabled }: { checked: boolean; disabled: boolean }) {
  return (
    <span
      aria-hidden
      className={`flex size-4 shrink-0 items-center justify-center rounded border transition-colors ${
        checked
          ? disabled
            ? "border-indigo-300 bg-indigo-300 text-white"
            : "border-indigo-600 bg-indigo-600 text-white"
          : "border-zinc-300 bg-white"
      }`}
    >
      {checked && <Icon name="check" size={12} />}
    </span>
  );
}

function RadioDot({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={`flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
        checked ? "border-indigo-600 bg-white" : "border-zinc-300 bg-white"
      }`}
    >
      {checked && <span className="size-2 rounded-full bg-indigo-600" />}
    </span>
  );
}
