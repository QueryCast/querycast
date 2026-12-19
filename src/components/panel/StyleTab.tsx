import { useDocumentStore } from "../../document/store";
import { TABLE_PAGE_SIZES } from "../../document/tablePaging";
import { isLiveSource, type DataWidget, type TablePageSize, type WidgetStyle } from "../../document/types";
import { hasBreakdown } from "../../query/sql";
import { useUiStore } from "../../ui/store";
import { canStack, isBarStacked } from "../../widgets/charts/breakdown";
import { chartMeta, hasCategorySeries, isChartType } from "../../widgets/meta";
import { autoTitle } from "../../widgets/title";
import { Row, Section, Segmented, SubOptions, TextInput, ToggleRow } from "./controls";
import { AxisRangeSection } from "./style/AxisRangeSection";
import { ComboSeriesSection } from "./style/ComboSeriesSection";
import { PeriodAnnotationsSection } from "./style/PeriodAnnotationsSection";
import { ReferenceLinesSection } from "./style/ReferenceLinesSection";
import { Select } from "../ui/Select";
import { ConditionalFormattingSection } from "./ConditionalFormattingSection";
import { HeatmapSection } from "./HeatmapSection";
import { NUMBER_FORMAT_OPTIONS } from "../ui/NumberFormatSelect";
import { chartOptionEdits, ChartOptionsSection, LEGEND_OPTIONS } from "./style/ChartOptionsSection";
import { BoxplotStyleSection } from "./style/BoxplotStyleSection";
import { GaugeStyleSection } from "./style/GaugeStyleSection";
import { HeatmapStyleSection } from "./style/HeatmapStyleSection";
import { HistogramStyleSection } from "./style/HistogramStyleSection";
import { MapStyleSection } from "./style/MapStyleSection";
import { PivotStyleSection } from "./style/PivotStyleSection";
import { WaterfallStyleSection } from "./style/WaterfallStyleSection";

type AreaStacking = "none" | "stacked" | "percent";
const areaStackingOf = (s: WidgetStyle): AreaStacking => (s.percentStacked ? "percent" : s.stacked ? "stacked" : "none");

export function setAreaStacking(style: WidgetStyle, mode: AreaStacking): void {
  if (mode === "none") delete style.stacked;
  else style.stacked = true;
  if (mode === "percent") style.percentStacked = true;
  else delete style.percentStacked;
}

export function StyleTab({ widget }: { widget: DataWidget }) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const ds = useDocumentStore((s) => s.report.dataSources.find((d) => d.id === widget.dataSourceId));
  const sparklineTooSmall = useUiStore((st) => !!st.sparklineTooSmall[widget.id]);
  const fields = ds?.fields ?? [];
  if (!isChartType(widget.type)) {
    const param = widget.type === "parameter" ? ds?.parameters?.find((p) => p.id === widget.parameterId) : undefined;
    const field = fields.find((f) => f.id === widget.query.dimensions[0]?.fieldId);
    const st = widget.style;
    return (
      <div>
        <Section title="Label">
          <ToggleRow label="Show label" checked={st.showTitle !== false} onChange={(v) => updateWidget(widget.id, (w) => void (w.style.showTitle = v))} />
          <TextInput
            aria-label="Label"
            placeholder={param?.name ?? field?.name ?? "Label"}
            disabled={st.showTitle === false}
            value={st.title ?? ""}
            onChange={(e) =>
              updateWidget(
                widget.id,
                (w) => {
                  if (e.target.value === "") delete w.style.title;
                  else w.style.title = e.target.value;
                },
                "title",
              )
            }
          />
        </Section>
      </div>
    );
  }

  const s = widget.style;
  const set = <K extends keyof WidgetStyle>(key: K, value: WidgetStyle[K], coalesce?: string) =>
    updateWidget(
      widget.id,
      (w) => {
        if (value === undefined || value === "") delete w.style[key];
        else w.style[key] = value;
      },
      coalesce,
    );

  const type = widget.type;
  const hasDateField = fields.some((f) => f.type === "date");
  const placeholderTitle = autoTitle(widget, fields);
  const meta = chartMeta(type);
  const legendToggle = meta.legend !== false;
  const labelsToggle = meta.dataLabels !== false;

  return (
    <div>
      <Section title="Title">
        <ToggleRow label="Show title" checked={s.showTitle !== false} onChange={(v) => set("showTitle", v)} />
        <TextInput
          aria-label="Title"
          placeholder={placeholderTitle}
          disabled={s.showTitle === false}
          value={s.title ?? ""}
          onChange={(e) => set("title", e.target.value, "title")}
        />
      </Section>

      {meta.echarts && (legendToggle || labelsToggle) && (
        <Section title="Chart">
          {type === "bar" && (
            <>
              <ToggleRow label="Horizontal" checked={!!s.horizontal} onChange={(v) => set("horizontal", v)} />
              <ToggleRow
                label="Stacked"
                checked={isBarStacked(s, hasBreakdown(type, widget.query), widget.query.metrics.length)}
                onChange={(v) => set("stacked", v)}
                disabled={!canStack(hasBreakdown(type, widget.query), widget.query.metrics.length)}
              />
            </>
          )}
          {type === "line" && (
            <>
              <ToggleRow label="Smooth lines" checked={!!s.smooth} onChange={(v) => set("smooth", v)} />
              <ToggleRow label="Fill area" checked={!!s.area} onChange={(v) => set("area", v)} />
            </>
          )}
          {type === "area" && (
            <>
              <ToggleRow label="Smooth lines" checked={!!s.smooth} onChange={(v) => set("smooth", v)} />
              <Row label="Stacking">
                <div className="w-[176px]">
                  <Segmented<AreaStacking>
                    ariaLabel="Stacking"
                    value={areaStackingOf(s)}
                    onChange={(v) => updateWidget(widget.id, (w) => setAreaStacking(w.style, v))}
                    options={[
                      { value: "none", label: "None" },
                      { value: "stacked", label: "Stacked" },
                      { value: "percent", label: "100%", title: "Each category's values as shares of its total" },
                    ]}
                  />
                </div>
              </Row>
            </>
          )}
          {type === "combo" && <ToggleRow label="Smooth lines" checked={!!s.smooth} onChange={(v) => set("smooth", v)} />}
          {type === "pie" && <ToggleRow label="Donut" checked={!!s.donut} onChange={(v) => set("donut", v)} />}
          {legendToggle && <ToggleRow label="Legend" checked={!!s.showLegend} onChange={(v) => set("showLegend", v)} />}
          {s.showLegend && (chartMeta(type).chartOptions || type === "pie") && (
            <SubOptions
              label="Legend options"
              note={type === "pie" && s.pieLegendTable && (s.legendPosition === "top" || s.legendPosition === "bottom") && (
                <p role="note" className="text-xs leading-snug text-zinc-500">
                  Values show when the legend is beside the pie. Set Position to Automatic, Left or Right.
                </p>
              )}
            >
              {chartMeta(type).chartOptions && (
                <Row label="Position">
                  <Select
                    value={s.legendPosition ?? "auto"}
                    onChange={(v) => updateWidget(widget.id, (w) => chartOptionEdits.legendPosition(w.style, v))}
                    ariaLabel="Legend position"
                    className="w-[156px]"
                    options={LEGEND_OPTIONS}
                  />
                </Row>
              )}
              {type === "pie" && (
                <ToggleRow
                  label="Show value and %"
                  checked={!!s.pieLegendTable}
                  onChange={(v) => updateWidget(widget.id, (w) => {
                    if (v) w.style.pieLegendTable = true;
                    else delete w.style.pieLegendTable;
                  })}
                />
              )}
            </SubOptions>
          )}
          {labelsToggle && <ToggleRow label="Data labels" checked={!!s.showLabels} onChange={(v) => set("showLabels", v)} />}
          {type === "pie" && s.showLabels && (
            <SubOptions label="Data label options">
              <Row label="Position">
                <div className="w-[156px]">
                  <Segmented<"outside" | "inside">
                    ariaLabel="Label position"
                    value={s.pieLabelPosition ?? "outside"}
                    onChange={(v) => updateWidget(widget.id, (w) => {
                      if (v === "outside") delete w.style.pieLabelPosition;
                      else w.style.pieLabelPosition = v;
                    })}
                    options={[
                      { value: "outside", label: "Outside", title: "Name and % around the pie" },
                      { value: "inside", label: "Inside", title: "% inside the slices that have room for it" },
                    ]}
                  />
                </div>
              </Row>
            </SubOptions>
          )}
        </Section>
      )}

      {type === "combo" && <ComboSeriesSection widget={widget} fields={fields} />}
      {chartMeta(type).chartOptions && <ChartOptionsSection widget={widget} />}
      {chartMeta(type).valueAxes && <AxisRangeSection widget={widget} />}
      {chartMeta(type).valueAxes && <ReferenceLinesSection widget={widget} fields={fields} />}
      {hasCategorySeries(type) && <PeriodAnnotationsSection widget={widget} fields={fields} />}
      {type === "waterfall" && <WaterfallStyleSection widget={widget} />}
      {type === "gauge" && <GaugeStyleSection widget={widget} />}
      {type === "heatmap" && <HeatmapStyleSection widget={widget} />}
      {type === "histogram" && <HistogramStyleSection widget={widget} />}
      {type === "boxplot" && <BoxplotStyleSection widget={widget} live={ds ? isLiveSource(ds) : false} />}
      {type === "pivot" && <PivotStyleSection widget={widget} />}
      {(type === "filledMap" || type === "bubbleMap") && (
        <MapStyleSection widget={widget} location={fields.find((f) => f.id === widget.query.dimensions[0]?.fieldId)} />
      )}

      {type === "scorecard" && (
        <Section title="Scorecard">
          <ToggleRow
            label="Sparkline"
            checked={!!s.showSparkline}
            onChange={(v) => set("showSparkline", v || undefined)}
            disabled={!hasDateField && !s.showSparkline}
          />
          {!hasDateField && (
            <p role="note" className="text-xs leading-snug text-zinc-500">
              Sparkline needs a date field in the data source.
            </p>
          )}
          {hasDateField && sparklineTooSmall && (
            <p role="note" className="text-xs leading-snug text-amber-700">
              The card is too small to show the sparkline. Make it taller.
            </p>
          )}
        </Section>
      )}

      {type === "table" && (
        <Section title="Table">
          <ToggleRow
            label="Totals row"
            checked={!!s.showTotals}
            onChange={(v) => set("showTotals", v || undefined)}
            disabled={widget.query.metrics.length === 0}
          />
          <Row label="Rows">
            <Select
              value={s.pageSize === undefined ? "scroll" : String(s.pageSize)}
              onChange={(v) => set("pageSize", v === "scroll" ? undefined : (Number(v) as TablePageSize))}
              ariaLabel="Table rows"
              className="w-[156px]"
              width={200}
              options={[
                { value: "scroll", label: "Scroll" },
                ...TABLE_PAGE_SIZES.map((size) => ({ value: String(size), label: `Pages of ${size}` })),
              ]}
            />
          </Row>
        </Section>
      )}

      {(type === "table" || type === "pivot") && <HeatmapSection widget={widget} fields={fields} />}
      {(type === "table" || type === "pivot") && <ConditionalFormattingSection widget={widget} fields={fields} />}

      <Section title="Numbers">
        <Row label="Format">
          <Select
            value={s.numberFormat ?? "auto"}
            onChange={(v) => set("numberFormat", v)}
            ariaLabel="Number format"
            className="w-[156px]"
            width={200}
            options={NUMBER_FORMAT_OPTIONS}
          />
        </Row>
        {s.numberFormat === "currency" && (
          <SubOptions label="Number format options">
            <Row label="Currency" htmlFor={`cur-${widget.id}`}>
              <TextInput
                id={`cur-${widget.id}`}
                className="w-[156px] uppercase"
                placeholder="USD"
                maxLength={3}
                value={s.currency ?? ""}
                onChange={(e) => set("currency", e.target.value.toUpperCase().replace(/[^A-Z]/g, ""), "currency")}
              />
            </Row>
          </SubOptions>
        )}
      </Section>
    </div>
  );
}
