import { useDocumentStore } from "../../../document/store";
import type { DataWidget, Field, NamedPeriod, PeriodAnnotations, WidgetStyle } from "../../../document/types";
import { shortRange } from "../../controls/datePicker";
import { Row, Section, Segmented, SubOptions } from "../controls";

type PeriodAnnotationMode = "none" | "all" | "selected";

function periodAnnotationMode(setting: PeriodAnnotations | undefined): PeriodAnnotationMode {
  if (setting === undefined) return "none";
  return setting === "all" ? "all" : "selected";
}

const periodAnnotationEdits = {
  setMode(style: WidgetStyle, mode: PeriodAnnotationMode, availableIds: readonly string[]): void {
    if (mode === "none") {
      delete style.periodAnnotations;
      return;
    }
    if (mode === "all") {
      style.periodAnnotations = "all";
      return;
    }
    if (style.periodAnnotations === "all") {
      style.periodAnnotations = [...availableIds];
    } else if (!Array.isArray(style.periodAnnotations)) {
      style.periodAnnotations = [];
    }
  },
  togglePeriod(style: WidgetStyle, periodId: string, availableIds: readonly string[]): void {
    const current =
      style.periodAnnotations === "all"
        ? new Set(availableIds)
        : new Set(Array.isArray(style.periodAnnotations) ? style.periodAnnotations : []);
    if (current.has(periodId)) current.delete(periodId);
    else current.add(periodId);
    style.periodAnnotations = availableIds.filter((id) => current.has(id));
  },
};

const EMPTY_PERIODS: readonly NamedPeriod[] = [];

function hasDateDimension(widget: DataWidget, fields: readonly Field[]): boolean {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const d0 = widget.query.dimensions[0];
  if (d0 && byId.get(d0.fieldId)?.type === "date") return true;
  return Boolean(widget.drill?.hierarchy.some((dim) => byId.get(dim.fieldId)?.type === "date"));
}

export function PeriodAnnotationsSection({ widget, fields }: { widget: DataWidget; fields: readonly Field[] }) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const periods = useDocumentStore((s) => s.report.namedPeriods) ?? EMPTY_PERIODS;
  const setting = widget.style.periodAnnotations;
  const hasDate = hasDateDimension(widget, fields);

  if (!hasDate && setting === undefined) return null;

  const mode = periodAnnotationMode(setting);
  const availableIds = periods.map((p) => p.id);
  const selectedIds = new Set(Array.isArray(setting) ? setting : []);
  const noPeriods = periods.length === 0;
  const primarySort = widget.query.sort[0]?.column;
  const sortedByOther = hasDate && mode !== "none" && !noPeriods && primarySort !== undefined && primarySort !== "d0";

  return (
    <Section title="Annotations">
      <div data-testid="period-annotations-section" className="flex flex-col gap-2">
        <Row label="Show named periods" stacked>
          <Segmented<PeriodAnnotationMode>
            ariaLabel="Show named periods"
            value={mode}
            onChange={(next) => updateWidget(widget.id, (w) => periodAnnotationEdits.setMode(w.style, next, availableIds))}
            options={[
              { value: "none", label: "None" },
              { value: "all", label: "All", disabled: noPeriods && mode !== "all" },
              { value: "selected", label: "Chosen", disabled: noPeriods && mode !== "selected" },
            ]}
          />
        </Row>

        {!hasDate && (
          <p role="note" className="text-xs leading-snug text-muted-foreground">
            Annotations appear when the chart uses a date dimension.
          </p>
        )}

        {hasDate && noPeriods && (
          <p role="note" className="text-xs leading-snug text-muted-foreground">
            Add named periods in Report settings to annotate this chart.
          </p>
        )}

        {sortedByOther && (
          <p role="note" className="text-xs leading-snug text-muted-foreground">
            Annotations appear when the chart is sorted by date.
          </p>
        )}

        {mode === "selected" && periods.length > 0 && (
          <SubOptions label="Chosen named periods">
            <div className="flex max-h-48 flex-col gap-1 overflow-y-auto pr-0.5">
              {periods.map((period) => {
                const checked = selectedIds.has(period.id);
                const dates = shortRange(period.from, period.to, "");
                return (
                  <label
                    key={period.id}
                    className="flex cursor-pointer items-start gap-2 rounded px-1.5 py-1 text-xs transition-colors hover:bg-secondary-hover"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => updateWidget(widget.id, (w) => periodAnnotationEdits.togglePeriod(w.style, period.id, availableIds))}
                      className="mt-0.5 size-3.5 shrink-0 accent-primary"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-secondary-foreground" title={period.name}>
                        {period.name}
                      </span>
                      <span className="block truncate text-[11px] tabular-nums text-subtle-foreground">
                        {dates}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </SubOptions>
        )}
      </div>
    </Section>
  );
}
