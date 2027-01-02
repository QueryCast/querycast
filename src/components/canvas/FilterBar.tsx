import { useDocumentStore } from "../../document/store";
import type { DataSource, FilterClause, FilterState } from "../../document/types";
import { toIsoDate } from "../../query/calendar";
import { useUiStore } from "../../ui/store";
import { formatDimensionValue, formatRangeText } from "../../widgets/format";
import { ReportColumn } from "../ReportColumn";
import { Icon } from "../ui/Icon";

const MAX_SHOWN_VALUES = 3;

type ChipPart = { field: string; text: string; full: string };

function describe(clause: FilterClause, source: DataSource | undefined, fiscalYearStartMonth?: number): ChipPart | null {
  const field = source?.fields.find((x) => x.id === clause.dimension.fieldId) ?? null;
  const name = field?.name ?? clause.dimension.fieldId;
  const fmt = (v: unknown) => (v === null ? "(blank)" : formatDimensionValue(v, field, clause.dimension.granularity, fiscalYearStartMonth));

  if (clause.kind === "in") {
    if (clause.values.length === 0) return null;
    const all = clause.values.map(fmt);
    const shown = all.slice(0, MAX_SHOWN_VALUES).join(", ");
    const more = all.length > MAX_SHOWN_VALUES ? ` +${all.length - MAX_SHOWN_VALUES}` : "";
    return { field: name, text: `${shown}${more}`, full: all.join(", ") };
  }
  if (clause.kind === "contains") {
    if (clause.text === "") return null;
    const text = `contains “${clause.text}”`;
    return { field: name, text, full: text };
  }
  const from = typeof clause.from === "string" ? (toIsoDate(clause.from) ?? clause.from) : clause.from;
  const to = typeof clause.to === "string" ? (toIsoDate(clause.to) ?? clause.to) : clause.to;
  if (from === undefined && to === undefined) return null;
  const text = from !== undefined && to !== undefined ? formatRangeText(fmt(from), fmt(to), clause.toExclusive) : from !== undefined ? `from ${fmt(from)}` : `until ${fmt(to)}`;
  return { field: name, text, full: text };
}

export function describeFilters(filters: FilterState, sources: DataSource[], fiscalStart: number | undefined) {
  const out: { key: string; parts: ChipPart[]; scope?: string }[] = [];
  for (const [key, f] of Object.entries(filters)) {
    const source = sources.find((d) => d.id === f.dataSourceId);
    const parts = (f.clauses ?? [f.clause]).map((clause) => describe(clause, source, fiscalStart)).filter((part) => part !== null);
    if (parts.length) {
      const scope =
        f.targetWidgetIds === undefined
          ? undefined
          : f.targetWidgetIds.length === 1
            ? "1 chart"
            : `${f.targetWidgetIds.length} charts`;
      out.push({ key, parts, ...(scope !== undefined && { scope }) });
    }
  }
  return out;
}

// Always rendered at a fixed height so the canvas does not shift when a filter appears.
export function FilterBar() {
  const filters = useUiStore((s) => s.filters);
  const sources = useDocumentStore((s) => s.report.dataSources);
  const fiscalStart = useDocumentStore((s) => s.report.calendar?.fiscalYearStartMonth);
  const clearFilter = useUiStore((s) => s.clearFilter);
  const clearAllFilters = useUiStore((s) => s.clearAllFilters);
  const chips = describeFilters(filters, sources, fiscalStart);

  return (
    <div data-no-shortcuts aria-label="Active filters" role="region" className="h-9 shrink-0 border-b border-[var(--qc-border)] bg-[var(--qc-bg)] text-[var(--qc-text)]">
      <ReportColumn className="h-full gap-2">
        <Icon name="filter" size={14} className={chips.length ? "shrink-0 text-[var(--qc-accent)]" : "shrink-0 text-[var(--qc-muted)]"} />
        {chips.length === 0 ? (
          <span className="truncate text-xs text-[var(--qc-muted)]">No filters. Click a chart or use a control to filter the page</span>
        ) : (
          <ul className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [scrollbar-width:none]">
            {chips.map((c) => (
              <li
                key={c.key}
                title={`${c.parts.map((part) => `${part.field}: ${part.full}`).join(" · ")}${c.scope ? ` (${c.scope})` : ""}`}
                data-filter-chip={c.key}
                className="flex h-6 max-w-64 shrink-0 items-center gap-1 rounded-md border pl-2 pr-0.5 text-xs text-[var(--qc-text)]"
              >
                <span className="min-w-0 truncate">
                  {c.parts.map((part, i) => (
                    <span key={i}>
                      {i > 0 && " · "}
                      <span className="font-semibold">{part.field}</span>
                      <span className="text-[var(--qc-muted)]">: </span>
                      {part.text}
                    </span>
                  ))}
                  {c.scope && <span className="text-[var(--qc-muted)]"> · {c.scope}</span>}
                </span>
                <button
                  type="button"
                  aria-label={`Remove filter ${c.parts.map((part) => part.field).join(" and ")}`}
                  onClick={() => clearFilter(c.key)}
                  className="flex size-6 shrink-0 items-center justify-center rounded text-[var(--qc-muted)] hover:bg-[color-mix(in_srgb,var(--qc-text)_10%,transparent)] hover:text-[var(--qc-text)]"
                >
                  <Icon name="x" size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}
        {chips.length > 0 && (
          <button
            type="button"
            onClick={clearAllFilters}
            className="ml-auto h-6 shrink-0 whitespace-nowrap rounded-md px-2 text-xs font-medium text-[var(--qc-muted)] hover:bg-[color-mix(in_srgb,var(--qc-text)_9%,transparent)] hover:text-[var(--qc-text)]"
          >
            Clear all
          </button>
        )}
      </ReportColumn>
    </div>
  );
}

/** The embed page's stand-in for the filter bar: one icon button in its bottom bar, only while something is filtered. */
export function FilterSummary() {
  const filters = useUiStore((s) => s.filters);
  const sources = useDocumentStore((s) => s.report.dataSources);
  const fiscalStart = useDocumentStore((s) => s.report.calendar?.fiscalYearStartMonth);
  const clearAllFilters = useUiStore((s) => s.clearAllFilters);
  const parts = describeFilters(filters, sources, fiscalStart).flatMap((chip) => chip.parts);
  if (parts.length === 0) return null;
  const full = parts.map((part) => `${part.field}: ${part.full}`).join(" · ");
  return (
    <button
      type="button"
      onClick={clearAllFilters}
      title={`Clear filters (${full})`}
      aria-label={`Clear filters: ${full}`}
      className="flex h-6 items-center gap-1 rounded-md px-1.5 hover:bg-[color-mix(in_srgb,var(--qc-text)_9%,transparent)]"
    >
      <Icon name="filter" size={13} className="shrink-0 text-[var(--qc-accent)]" />
      <Icon name="x" size={12} className="shrink-0 text-[var(--qc-muted)]" />
    </button>
  );
}
