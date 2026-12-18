import { useState } from "react";
import { useDocumentStore } from "../../document/store";
import type { Aggregation, ChartType, DataSource, DimensionRef, Field, MetricRef, NumberFormatSettings, SortSpec, DataWidget } from "../../document/types";
import { defaultSpecFor, dimensionFor, metricFor, RECORD_COUNT } from "../../widgets/defaults";
import { customLabel, dimensionLabel, metricLabel, isPercentCalculation, metricUsesFieldFormat } from "../../widgets/format";
import { AGGREGATION_LABELS, AGGREGATION_SHORT, allowedAggregations, CHART_META, chartMeta, defaultAggregation, isChartType, supportsBreakdown, supportsMetricCalculations, type ChartMeta } from "../../widgets/meta";
import { syncDrill } from "../../widgets/drill";
import { moveMetricStyle, removeMetricStyle } from "../../widgets/metricStyle";
import { addBreakdown, moveSlot, moveSort, pruneSort, removeSlot } from "../../widgets/querySpec";
import { comparisonColumnDefs } from "../../widgets/tableComparison";
import { crossFilterEnabled } from "../../query/interaction";
import { MAX_OPTIONAL_METRICS } from "../../query/optionalMetrics";
import { DEFAULT_BREAKDOWN_LIMIT } from "../../query/sql";
import { pivotColumnCount } from "../../query/pivotQuery";
import { FieldTypeIcon } from "../FieldTypeIcon";
import { semanticOf } from "../../document/fieldSemantics";
import { Icon } from "../ui/Icon";
import { ListPopover, type ListOption } from "../ui/ListPopover";
import { DimensionOptionsMenu, MetricOptionsMenu } from "./SlotOptionsMenu";
import { Select } from "../ui/Select";
import { isAggregatedField } from "../../query/formula";
import { AddSlotButton, FieldPicker, RECORD_COUNT_VALUE } from "./FieldPicker";
import { MiniButton, Row, Section, TextInput, ToggleRow } from "./controls";
import { FilterList } from "../filters/FilterList";
import { ComparisonSection } from "./ComparisonSection";
import { ControlTab } from "./ControlTab";
import { DateRangeSection } from "./DateRangeSection";
import { DrillSection } from "./DrillSection";
import { GeoLocationHelper } from "./GeoLocationHelper";
import { DragHandle, granularitiesFor, useSortable, type HandleProps } from "./slots";
import { returnFocus } from "../ui/Popover";


export function DataTab({ widget }: { widget: DataWidget }) {
  const sources = useDocumentStore((s) => s.report.dataSources);
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const ds = sources.find((d) => d.id === widget.dataSourceId);
  const meta = isChartType(widget.type) ? CHART_META[widget.type] : null;
  const breakdown = meta?.breakdown ?? false;
  // hierarchy[0] must follow dimensions[0] whatever the edit was.
  const update = (recipe: (w: DataWidget) => void, key?: string) =>
    updateWidget(
      widget.id,
      (w) => {
        recipe(w);
        syncDrill(w);
      },
      key,
    );
  // A numeric-only slot can't swap with a category slot, so those charts don't offer reordering.
  const dimSortable = !isChartType(widget.type) || chartMeta(widget.type).numericDimension === undefined;
  const dimSort = useSortable(dimSortable ? Math.min(widget.query.dimensions.length, breakdown ? 1 : (meta?.maxDimensions ?? 0)) : 0, (from, to) =>
    update((w) => moveSlot(w.query, "d", from, to, { breakdown })),
  );
  const metricSort = useSortable(widget.query.metrics.length, (from, to) =>
    update((w) => {
      const count = w.query.metrics.length;
      moveSlot(w.query, "m", from, to);
      moveMetricStyle(w, from, to, count);
    }),
  );
  const optMetricSort = useSortable(widget.optionalMetrics?.length ?? 0, (from, to) =>
    update((w) => {
      const list = w.optionalMetrics;
      if (!list || from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return;
      const [moved] = list.splice(from, 1);
      list.splice(to, 0, moved!);
    }),
  );
  if (!meta) {
    return (
      <div>
        <ControlTab widget={widget} />
        {widget.type !== "parameter" && (
          <div className="border-t border-zinc-100">
            <Section title="Filters">
              <FilterList target={{ level: "widget", widgetId: widget.id }} dataSourceId={widget.dataSourceId} />
            </Section>
          </div>
        )}
      </div>
    );
  }

  const fields = ds?.fields ?? [];
  const numericFields = fields.filter((f) => f.type === "number" && !isAggregatedField(f, fields));
  const q = widget.query;
  const mainCount = breakdown ? 1 : meta.maxDimensions;
  const metaFacts = chartMeta(widget.type as ChartType);
  const slotLabels = breakdown ? undefined : metaFacts.dimensionSlotLabels;
  const metricSlotLabels = metaFacts.metricSlotLabels;
  const breakdownLabel = metaFacts.dimensionSlotLabels?.[1] ?? "Breakdown dimension";
  const isNumericSlot = (index: number) => metaFacts.numericDimension === index;

  const changeDataSource = (id: string) => {
    const next = sources.find((d) => d.id === id);
    if (!next || next.id === widget.dataSourceId || !isChartType(widget.type)) return;
    const fresh = defaultSpecFor(widget.type, next.fields);
    update((w) => {
      w.dataSourceId = next.id;
      w.query = { ...fresh.query, filters: [] };
      delete w.drill; // levels refer to the old source's fields
      delete w.dateRangeDimension;
      delete w.filterIds; // saved filters belong to the previous data source
      delete w.optionalMetrics; // optional metrics refer to the old source's fields
    });
  };

  return (
    <div>
      <Section title="Data source">
        <Select
          value={widget.dataSourceId}
          onChange={changeDataSource}
          ariaLabel="Data source"
          options={sources.map((d) => ({ value: d.id, label: d.name, icon: <Icon name="table" size={14} className="text-zinc-500" /> }))}
        />
      </Section>

      <DateRangeSection widget={widget} fields={fields} update={update} />
      <ComparisonSection widget={widget} fields={fields} update={update} />

      {widget.type === "pivot" && <PivotDimensionSections widget={widget} ds={ds} update={update} />}

      {meta.maxDimensions > 0 && widget.type !== "pivot" && (
        <Section title={meta.dimensionLabel}>
          {q.dimensions.slice(0, mainCount).map((d, i) => (
            <div key={i} {...dimSort.item(i)}>
              {slotLabels && <SlotCaption>{slotLabels[i]}</SlotCaption>}
              <DimensionRow
                dim={d}
                index={i}
                ds={ds}
                fields={isNumericSlot(i) ? numericFields : fields}
                accepts={isNumericSlot(i) ? (f) => f.type === "number" : undefined}
                label={slotLabels?.[i]}
                handle={dimSort.handle(i, `Reorder dimension ${i + 1}`)}
                onChange={(next) => update((w) => void (w.query.dimensions[i] = next))}
                onRemove={() => update((w) => removeSlot(w.query, "d", i, { breakdown }))}
              />
            </div>
          ))}
          {q.dimensions.length < mainCount && (
            <AddSlotButton
              label={
                slotLabels?.[q.dimensions.length]
                  ? `Choose ${slotLabels[q.dimensions.length]!.toLowerCase()}`
                  : isNumericSlot(q.dimensions.length)
                    ? "Choose a numeric field"
                    : q.dimensions.length
                      ? "Add dimension"
                      : "Choose a dimension"
              }
              fields={isNumericSlot(q.dimensions.length) ? numericFields : fields}
              accepts={isNumericSlot(q.dimensions.length) ? (f) => f.type === "number" : undefined}
              dataSourceId={ds?.id}
              onPick={(id) => {
                const f = fields.find((x) => x.id === id);
                if (f) update((w) => void w.query.dimensions.push(dimensionFor(f)));
              }}
            />
          )}
          {metaFacts.numericDimension !== undefined && numericFields.length === 0 && (
            <p className="text-xs leading-snug text-zinc-500">This data source has no numeric fields.</p>
          )}
        </Section>
      )}

      {metaFacts.geoDimension && <GeoLocationHelper widget={widget} ds={ds} />}

      {breakdown && (
        <Section title={breakdownLabel}>
          {q.dimensions[1] && (
            <DimensionRow
              dim={q.dimensions[1]}
              index={1}
              label={breakdownLabel}
              ds={ds}
              onChange={(next) => update((w) => void (w.query.dimensions[1] = next))}
              onRemove={() => update((w) => removeSlot(w.query, "d", 1, { breakdown: true }))}
            />
          )}
          {!q.dimensions[1] && (
            <AddSlotButton
              label={`Choose a ${breakdownLabel.toLowerCase()}`}
              fields={fields}
              dataSourceId={ds?.id}
              onPick={(id) => {
                const f = fields.find((x) => x.id === id);
                if (f) {
                  update((w) => {
                    addBreakdown(w.query, dimensionFor(f));
                    if (isChartType(w.type) && CHART_META[w.type].autoLegend) w.style.showLegend = true;
                  });
                }
              }}
            />
          )}
          {q.dimensions[1] && (
            <>
              <Row label="Top values" htmlFor={`breakdown-limit-${widget.id}`}>
                <TextInput
                  id={`breakdown-limit-${widget.id}`}
                  inputMode="numeric"
                  placeholder={String(DEFAULT_BREAKDOWN_LIMIT)}
                  className="w-[156px]"
                  value={q.breakdownLimit ?? ""}
                  onChange={(e) => {
                    const digits = e.target.value.replace(/\D/g, "").slice(0, 3);
                    const n = digits === "" ? undefined : Math.max(1, Number(digits));
                    update((w) => {
                      if (n === undefined) delete w.query.breakdownLimit;
                      else w.query.breakdownLimit = n;
                    }, "breakdownLimit");
                  }}
                />
              </Row>
              <ToggleRow
                label="Group the rest as Others"
                checked={Boolean(q.breakdownOthers)}
                onChange={(on) => update((w) => void (on ? (w.query.breakdownOthers = true) : delete w.query.breakdownOthers))}
              />
            </>
          )}
        </Section>
      )}

      {meta.maxDimensions > 0 && metaFacts.drill !== false && <DrillSection widget={widget} ds={ds} update={update} />}

      {meta.maxMetrics > 0 && (
      <Section title={meta.metricLabel}>
        {q.metrics.map((m, i) => (
          <div key={i} {...metricSort.item(i)}>
            {metricSlotLabels && <SlotCaption>{metricSlotLabels[i]}</SlotCaption>}
            <MetricRow
              metric={m}
              index={i}
              ds={ds}
              handle={metricSort.handle(i, `Reorder metric ${i + 1}`)}
              onChange={(next) => update((w) => void (w.query.metrics[i] = next))}
              onRemove={() =>
                update((w) => {
                  const count = w.query.metrics.length;
                  removeSlot(w.query, "m", i);
                  // Combo series and reference lines on later metrics follow them.
                  removeMetricStyle(w, i, count);
                })
              }
              canCalculate={supportsMetricCalculations(widget.type)}
              onFormatChange={({ numberFormat, currency }, typing) => update((w) => {
                const metric = w.query.metrics[i];
                if (!metric) return;
                if (numberFormat === undefined) delete metric.numberFormat;
                else metric.numberFormat = numberFormat;
                if (currency === undefined) delete metric.currency;
                else metric.currency = currency;
              }, typing ? `metric:${i}:currency` : undefined)}
            />
          </div>
        ))}
        {q.metrics.length < meta.maxMetrics && (
          <AddSlotButton
            label={metricSlotLabels?.[q.metrics.length] ? `Add ${metricSlotLabels[q.metrics.length]!.toLowerCase()}` : q.metrics.length ? "Add metric" : "Choose a metric"}
            fields={fields}
            dataSourceId={ds?.id}
            recordCount
            metricsFirst
            onPick={(id) => {
              const f = fields.find((x) => x.id === id);
              const ref: MetricRef = id === RECORD_COUNT_VALUE || !f ? RECORD_COUNT : metricFor(f, fields);
              update((w) => {
                w.query.metrics.push(ref);
                // A second series needs a legend to be readable.
                if (w.query.metrics.length === 2 && isChartType(w.type) && CHART_META[w.type].autoLegend) w.style.showLegend = true;
              });
            }}
          />
        )}
      </Section>
      )}

      {metaFacts.optionalMetrics && (
        <Section title="Optional metrics">
          {(widget.optionalMetrics ?? []).map((m, i) => (
            <div key={i} {...optMetricSort.item(i)}>
              <MetricRow
                metric={m}
                index={i}
                ds={ds}
                optional
                handle={optMetricSort.handle(i, `Reorder optional metric ${i + 1}`)}
                onChange={(next) =>
                  update((w) => {
                    if (w.optionalMetrics) w.optionalMetrics[i] = next;
                  })
                }
                onRemove={() =>
                  update((w) => {
                    if (!w.optionalMetrics) return;
                    w.optionalMetrics.splice(i, 1);
                    if (w.optionalMetrics.length === 0) delete w.optionalMetrics;
                  })
                }
                canCalculate={supportsMetricCalculations(widget.type)}
                onFormatChange={({ numberFormat, currency }, typing) =>
                  update((w) => {
                    const metric = w.optionalMetrics?.[i];
                    if (!metric) return;
                    if (numberFormat === undefined) delete metric.numberFormat;
                    else metric.numberFormat = numberFormat;
                    if (currency === undefined) delete metric.currency;
                    else metric.currency = currency;
                  }, typing ? `optMetric:${i}:currency` : undefined)
                }
              />
            </div>
          ))}
          {(widget.optionalMetrics?.length ?? 0) < MAX_OPTIONAL_METRICS && (
            <AddSlotButton
              label="Add optional metric"
              fields={fields}
              dataSourceId={ds?.id}
              recordCount
              metricsFirst
              onPick={(id) => {
                const f = fields.find((x) => x.id === id);
                const ref: MetricRef = id === RECORD_COUNT_VALUE || !f ? RECORD_COUNT : metricFor(f, fields);
                update((w) => {
                  if (!w.optionalMetrics) w.optionalMetrics = [];
                  w.optionalMetrics.push(ref);
                });
              }}
            />
          )}
        </Section>
      )}

      {meta.rowLimit && <SortSection widget={widget} ds={ds} limit={meta.rowLimit} maxSorts={metaFacts.maxSorts} onUpdate={update} />}

      <Section title="Filters">
        <FilterList target={{ level: "widget", widgetId: widget.id }} dataSourceId={widget.dataSourceId} />
      </Section>

      {meta.crossFilterTarget && (
        <Section title="Interactions">
          <ToggleRow
            label="Cross-filtering"
            checked={crossFilterEnabled(widget)}
            onChange={(on) => update((w) => void (on ? delete w.crossFilter : (w.crossFilter = false)))}
          />
          {/* A cell filters by both of its values as one entry, so there is no multi-select to offer. */}
          <p className="text-xs leading-snug text-zinc-500">
            Clicking {meta.crossFilterTarget} filters the other widgets on this data source.
            {metaFacts.cellFilter || metaFacts.rangeFilter ? " Clicking it again or Esc clears." : " Ctrl/⌘/Shift-click selects several; Esc clears."}
            {metaFacts.rangeFilter && " People opening a view link can't filter by bin, so they can't narrow in on single values."}
          </p>
        </Section>
      )}
    </div>
  );
}

function SlotCaption({ children }: { children: string | undefined }) {
  if (!children) return null;
  return <div className="mb-0.5 text-[11px] font-medium text-zinc-500">{children}</div>;
}

export const PIVOT_MAX_ROWS = 6;
export const PIVOT_MAX_COLUMNS = 3;

// Row and column dimensions both live in `query.dimensions` (rows first); `pivotColumns` counts the trailing column
// ones, and every edit keeps it in step.
function PivotDimensionSections({ widget, ds, update }: { widget: DataWidget; ds: DataSource | undefined; update: (r: (w: DataWidget) => void) => void }) {
  const q = widget.query;
  const fields = ds?.fields ?? [];
  const columnCount = Math.min(q.pivotColumns ?? 0, q.dimensions.length);
  const rowCount = q.dimensions.length - columnCount;
  const rowSort = useSortable(rowCount, (from, to) => update((w) => moveSlot(w.query, "d", from, to)));
  const colSort = useSortable(columnCount, (from, to) => update((w) => moveSlot(w.query, "d", rowCount + from, rowCount + to)));
  const setColumns = (w: DataWidget, n: number) => {
    if (n > 0) w.query.pivotColumns = n;
    else delete w.query.pivotColumns;
  };
  const section = (kind: "row" | "column") => {
    const offset = kind === "row" ? 0 : rowCount;
    const count = kind === "row" ? rowCount : columnCount;
    const max = kind === "row" ? PIVOT_MAX_ROWS : PIVOT_MAX_COLUMNS;
    const sort = kind === "row" ? rowSort : colSort;
    const noun = kind === "row" ? "row" : "column";
    return (
      <Section title={kind === "row" ? "Row dimensions" : "Column dimensions"}>
        {q.dimensions.slice(offset, offset + count).map((d, i) => (
          <div key={offset + i} {...sort.item(i)}>
            <DimensionRow
              dim={d}
              index={offset + i}
              ds={ds}
              label={`${kind === "row" ? "Row" : "Column"} dimension ${i + 1}`}
              handle={sort.handle(i, `Reorder ${noun} dimension ${i + 1}`)}
              onChange={(next) => update((w) => void (w.query.dimensions[offset + i] = next))}
              onRemove={() =>
                update((w) => {
                  removeSlot(w.query, "d", offset + i);
                  if (kind === "column") setColumns(w, columnCount - 1);
                })
              }
            />
          </div>
        ))}
        {count >= max && <p className="text-[11px] text-zinc-500">Up to {max} {noun} dimensions</p>}
        {count < max && (
          <AddSlotButton
            label={count ? `Add ${noun} dimension` : `Choose a ${noun} dimension`}
            fields={fields}
            dataSourceId={ds?.id}
            onPick={(id) => {
              const f = fields.find((x) => x.id === id);
              if (!f) return;
              update((w) => {
                // A new row goes after the last row; sorts on the column dimensions it pushes along follow them.
                if (kind === "row") {
                  w.query.dimensions.splice(rowCount, 0, dimensionFor(f));
                  w.query.sort = w.query.sort.map((s) => {
                    const m = /^d(\d+)$/.exec(s.column);
                    return m && Number(m[1]) >= rowCount ? { ...s, column: `d${Number(m[1]) + 1}` } : s;
                  });
                } else {
                  w.query.dimensions.push(dimensionFor(f));
                  setColumns(w, columnCount + 1);
                }
              });
            }}
          />
        )}
      </Section>
    );
  };
  return (
    <>
      {section("row")}
      {section("column")}
    </>
  );
}

type SlotProps = { index: number; ds: DataSource | undefined; onRemove: () => void; handle?: HandleProps };

function withLabel<T extends { label?: string }>(ref: T, label: string): T {
  const { label: _old, ...rest } = ref;
  return (label.trim() ? { ...rest, label } : rest) as T;
}

function DimensionRow({
  dim,
  onChange,
  label,
  fields: allowedFields,
  accepts,
  ...slot
}: SlotProps & {
  dim: DimensionRef;
  onChange: (d: DimensionRef) => void;
  label?: string;
  fields?: Field[];
  accepts?: (field: Field) => boolean;
}) {
  const savedCalendar = useDocumentStore((s) => s.report.calendar);
  const allFields = slot.ds?.fields ?? [];
  const field = allFields.find((f) => f.id === dim.fieldId) ?? null;
  const fields = allowedFields ?? allFields;
  return (
    <div className="flex items-center gap-1.5">
      {slot.handle && <DragHandle {...slot.handle} />}
      <FieldPicker
        fields={fields}
        accepts={accepts}
        dataSourceId={slot.ds?.id}
        value={field && fields.some((f) => f.id === field.id) ? field.id : null}
        ariaLabel={label ?? `Dimension ${slot.index + 1}`}
        className="min-w-0 flex-1"
        onChange={(id) => {
          const f = allFields.find((x) => x.id === id);
          if (f) onChange(f.type === "date" ? { fieldId: f.id, granularity: dim.granularity ?? "month" } : { fieldId: f.id });
        }}
      />
      {field?.type === "date" && (
        <Select
          value={dim.granularity ?? "month"}
          onChange={(g) => onChange({ ...dim, granularity: g })}
          ariaLabel="Date granularity"
          options={granularitiesFor(savedCalendar, dim.granularity)}
          className="w-[96px] shrink-0"
        />
      )}
      <DimensionOptionsMenu
        forLabel={(label ?? `Dimension ${slot.index + 1}`).toLowerCase()}
        label={dim.label}
        defaultLabel={dimensionLabel(withLabel(dim, ""), field)}
        onLabelChange={(next) => onChange(withLabel(dim, next))}
      />
      <MiniButton label={label ? `Remove ${label.toLowerCase()}` : "Remove dimension"} onClick={slot.onRemove} danger>
        <Icon name="x" size={14} />
      </MiniButton>
    </div>
  );
}

function MetricRow({
  metric,
  optional = false,
  onChange,
  canCalculate,
  onFormatChange,
  ...slot
}: SlotProps & {
  metric: MetricRef;
  optional?: boolean;
  onChange: (m: MetricRef) => void;
  canCalculate: boolean;
  onFormatChange: (next: NumberFormatSettings, typingCurrency?: boolean) => void;
}) {
  const fields = slot.ds?.fields ?? [];
  const field = metric.fieldId === "*" ? null : (fields.find((f) => f.id === metric.fieldId) ?? null);
  const aggs = allowedAggregations(field);
  const isRecordCount = metric.fieldId === "*";
  // An aggregated calculated field carries its own aggregation, so it gets no picker.
  const aggregated = field !== null && isAggregatedField(field, fields);
  const noun = optional ? "Optional metric" : "Metric";
  return (
    <div className="flex items-center gap-1">
      {slot.handle && <DragHandle {...slot.handle} />}
      <FieldPicker
        fields={fields}
        dataSourceId={slot.ds?.id}
        value={isRecordCount ? RECORD_COUNT_VALUE : (field?.id ?? null)}
        recordCount
        metricsFirst
        ariaLabel={`${noun} ${slot.index + 1}`}
        className="min-w-0 flex-1"
        onChange={(id) => {
          if (id === RECORD_COUNT_VALUE) return onChange(RECORD_COUNT);
          const f = fields.find((x) => x.id === id);
          if (!f) return;
          if (isAggregatedField(f, fields)) return onChange({ fieldId: f.id });
          const keep: Aggregation | null = metric.agg && allowedAggregations(f).includes(metric.agg) && !isRecordCount ? metric.agg : null;
          onChange({ fieldId: f.id, agg: keep ?? defaultAggregation(f) });
        }}
      />
      {aggregated ? null : isRecordCount ? (
        <span className="shrink-0 px-1 text-[13px] text-zinc-400" title="Record count">
          Count
        </span>
      ) : (
        <Select
          value={metric.agg ?? "sum"}
          onChange={(agg) => onChange({ ...metric, agg })}
          ariaLabel="Aggregation"
          options={aggs.map((a) => ({ value: a, label: AGGREGATION_LABELS[a] }))}
          renderValue={(o) => <span className="min-w-0 flex-1 truncate text-zinc-800">{AGGREGATION_SHORT[o.value as Aggregation]}</span>}
          size="compact"
          className="w-[84px] shrink-0"
          width={150}
        />
      )}
      <MetricOptionsMenu
        settings={metric}
        forLabel={`${noun.toLowerCase()} ${slot.index + 1}`}
        inheritLabel={isPercentCalculation(metric.showAs) ? "Percent (default)" : metricUsesFieldFormat(metric, field) ? "Field default" : "Chart default"}
        onCalculationChange={canCalculate ? (showAs) => {
          const next = { ...metric };
          if (showAs) next.showAs = showAs;
          else delete next.showAs;
          onChange(next);
        } : undefined}
        onChange={onFormatChange}
        label={metric.label}
        defaultLabel={metricLabel(withLabel(metric, ""), field)}
        onLabelChange={(next) => onChange(withLabel(metric, next))}
      />
      <MiniButton label={`Remove ${noun.toLowerCase()}`} onClick={slot.onRemove} danger>
        <Icon name="x" size={14} />
      </MiniButton>
    </div>
  );
}

function SortSection({ widget, ds, limit, maxSorts, onUpdate }: {
  widget: DataWidget;
  ds: DataSource | undefined;
  limit: NonNullable<ChartMeta["rowLimit"]>;
  maxSorts?: number;
  onUpdate: (r: (w: DataWidget) => void, key?: string) => void;
}) {
  const q = widget.query;
  const fields = ds?.fields ?? [];
  const columnOptions: ListOption<string>[] = [
    ...q.dimensions
      .map((d, i) => ({ d, i }))
      // A breakdown, a pivot's column dimensions, or a chart's numeric value dimension can't order the chart's rows.
      .filter(({ i }) => {
        if (supportsBreakdown(widget.type) && i > 0) return false;
        if (widget.type === "pivot" && i >= q.dimensions.length - pivotColumnCount(q)) return false;
        if (isChartType(widget.type) && chartMeta(widget.type).numericDimension === i) return false;
        return true;
      })
      .map(({ d, i }) => ({
      value: `d${i}`,
      label: customLabel(d) ?? fields.find((f) => f.id === d.fieldId)?.name ?? "(missing field)",
      group: "Dimensions",
      icon: (() => {
        const f = fields.find((x) => x.id === d.fieldId);
        return f ? <FieldTypeIcon type={f.type} role={f.role} semantic={semanticOf(f)} /> : undefined;
      })(),
    })),
    ...q.metrics.flatMap((m, i): ListOption<string>[] => {
      const label = metricLabel(m, m.fieldId === "*" ? null : (fields.find((f) => f.id === m.fieldId) ?? null));
      const icon = (
        <span className="inline-flex size-5 items-center justify-center rounded bg-emerald-50 text-emerald-600">
          <Icon name="number" size={14} />
        </span>
      );
      const base: ListOption<string> = { value: `m${i}`, label, group: "Metrics", icon };
      if (widget.type !== "table" || widget.comparison === undefined) return [base];
      return [
        base,
        ...comparisonColumnDefs(widget.style.comparisonDisplay, i, label).map((col) => ({
          value: col.id,
          label: col.ariaLabel,
          group: "Comparison",
          icon,
        })),
      ];
    }),
  ];

  const rowLimit = (
    <Row label={limit.label} htmlFor={`limit-${widget.id}`}>
      <TextInput
        id={`limit-${widget.id}`}
        inputMode="numeric"
        placeholder={limit.appliedBy === "renderer" ? String(limit.defaultValue) : limit.whenEmpty !== undefined ? String(limit.whenEmpty) : "No limit"}
        className="w-[156px]"
        value={q.limit ?? ""}
        onChange={(e) => {
          const digits = e.target.value.replace(/\D/g, "").slice(0, 5);
          // Not clamped to the pie's minimum of 2 here (typing "15" starts with "1"); the pie renderer applies it.
          const n = digits === "" ? undefined : Math.max(1, Number(digits));
          onUpdate((w) => {
            if (n === undefined) delete w.query.limit;
            else w.query.limit = n;
          }, "limit");
        }}
      />
    </Row>
  );

  return <SortListSection columnOptions={columnOptions} sort={q.sort} maxSorts={maxSorts} onUpdate={onUpdate} rowLimit={rowLimit} />;
}

function SortListSection({
  columnOptions,
  sort,
  maxSorts,
  onUpdate,
  rowLimit,
}: {
  columnOptions: ListOption<string>[];
  sort: SortSpec[];
  maxSorts?: number;
  onUpdate: (r: (w: DataWidget) => void, key?: string) => void;
  rowLimit: React.ReactNode;
}) {
  const validSet = new Set(columnOptions.map((o) => o.value));
  const sorts = sort.filter((s, i) => validSet.has(s.column) && sort.findIndex((t) => t.column === s.column) === i);
  const usedCols = new Set(sorts.map((s) => s.column));
  const remaining = columnOptions.filter((o) => !usedCols.has(o.value));
  const canAdd = remaining.length > 0 && (maxSorts === undefined || sorts.length < maxSorts);

  const setColumn = (index: number, column: string) =>
    onUpdate((w) => {
      const next = sorts.map((s, i) => (i === index ? { ...s, column } : { ...s }));
      w.query.sort = next;
      pruneSort(w.query);
    });

  const toggleDir = (index: number) =>
    onUpdate((w) => {
      w.query.sort = sorts.map((s, i) => (i === index ? { column: s.column, dir: s.dir === "asc" ? "desc" : "asc" } : { ...s }));
    });

  const move = (from: number, to: number) =>
    onUpdate((w) => {
      w.query.sort = sorts.map((s) => ({ ...s }));
      moveSort(w.query, from, to);
    });
  const sortable = useSortable(sorts.length, move);

  const remove = (index: number) =>
    onUpdate((w) => {
      w.query.sort = sorts.filter((_, i) => i !== index).map((s) => ({ ...s }));
    });

  const add = (column: string) =>
    onUpdate((w) => {
      if (maxSorts !== undefined && sorts.length >= maxSorts) return;
      w.query.sort = [...sorts.map((s) => ({ ...s })), { column, dir: column.startsWith("m") ? "desc" : "asc" }];
      pruneSort(w.query);
    });

  return (
    <Section title="Sort & limit">
      {sorts.length === 0 ? (
        <p className="text-xs leading-snug text-zinc-500">Default order</p>
      ) : (
        <ol className="flex flex-col gap-1.5" aria-label="Sort columns">
          {sorts.map((s, i) => {
            const rowOptions = columnOptions.filter((o) => o.value === s.column || !usedCols.has(o.value));
            return (
              <li key={s.column} className="flex items-center gap-1" {...sortable.item(i)}>
                <DragHandle {...sortable.handle(i, `Reorder sort ${i + 1}`)} />
                {sorts.length > 1 && (
                  <span className="w-3.5 shrink-0 text-center text-[11px] tabular-nums text-zinc-400">{i + 1}</span>
                )}
                <Select
                  value={s.column}
                  onChange={(c) => setColumn(i, c)}
                  ariaLabel={`Sort column ${i + 1}`}
                  options={rowOptions}
                  width={240}
                  className="min-w-0 flex-1"
                />
                <button
                  type="button"
                  aria-label={`Sort direction ${i + 1}`}
                  title={s.dir === "asc" ? "Ascending (click for descending)" : "Descending (click for ascending)"}
                  onClick={() => toggleDir(i)}
                  className="flex h-7 shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50"
                >
                  <Icon name={s.dir === "asc" ? "arrowUp" : "arrowDown"} size={12} />
                  {s.dir === "asc" ? "Asc" : "Desc"}
                </button>
                <MiniButton label={`Remove sort ${i + 1}`} onClick={() => remove(i)} danger>
                  <Icon name="x" size={14} />
                </MiniButton>
              </li>
            );
          })}
        </ol>
      )}
      {canAdd && <AddSortButton options={remaining} onPick={add} />}
      {rowLimit}
    </Section>
  );
}

function AddSortButton({ options, onPick }: { options: ListOption<string>[]; onPick: (column: string) => void }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const close = () => {
    setOpen(false);
    returnFocus(anchor);
  };
  return (
    <>
      <button
        ref={setAnchor}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`flex h-7 w-full items-center gap-1.5 rounded-md border border-dashed px-2 text-[13px] transition-colors ${
          open ? "border-indigo-400 bg-indigo-50/50 text-indigo-700" : "border-zinc-300 text-zinc-500 hover:border-zinc-400 hover:bg-zinc-50 hover:text-zinc-700"
        }`}
      >
        <Icon name="plus" size={14} />
        Add sort
      </button>
      <ListPopover anchor={anchor} open={open} onClose={close} options={options} onSelect={onPick} width={240} />
    </>
  );
}
