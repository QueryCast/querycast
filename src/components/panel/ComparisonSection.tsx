import { useDocumentStore } from "../../document/store";
import type { DataWidget, DeltaDisplay, Field, ComparisonMode, TableComparisonDisplay } from "../../document/types";
import { breakdownComparisonSuppression, calculationComparisonSuppression, COMPARISON_MODE_NOTES, COMPARISON_MODES, SUPPRESSION_MESSAGES, supportsComparison } from "../../query/comparisonSpec";
import { hasBreakdown } from "../../query/sql";
import { hasCurrentPeriod } from "../../query/widgetDateRange";
import { useUiStore } from "../../ui/store";
import { pruneHiddenComparisonSorts, TABLE_COMPARISON_MODES } from "../../widgets/tableComparison";
import { Select } from "../ui/Select";
import { Row, Section, Segmented, SubOptions, ToggleRow } from "./controls";

const DELTA_OPTIONS: { value: DeltaDisplay; label: string }[] = [
  { value: "percent", label: "% change" },
  { value: "absolute", label: "Absolute" },
  { value: "both", label: "Both" },
];

export function ComparisonSection({ widget, fields, update }: {
  widget: DataWidget;
  fields: Field[];
  update: (recipe: (widget: DataWidget) => void) => void;
}) {
  const filters = useUiStore((s) => s.filters);
  const namedPeriods = useDocumentStore((s) => s.report.namedPeriods);
  if (!supportsComparison(widget.type)) return null;

  const mode = widget.comparison;
  const unavailable = mode !== undefined && !hasCurrentPeriod(widget, fields, filters, namedPeriods);
  const paused = mode !== undefined && !unavailable
    ? (calculationComparisonSuppression(widget.query, fields, hasBreakdown(widget.type, widget.query)) ??
      (hasBreakdown(widget.type, widget.query) ? breakdownComparisonSuppression(widget.query.metrics.length) : null))
    : null;

  return (
    <Section title="Comparison">
      <Select<ComparisonMode | "off">
        ariaLabel="Comparison"
        value={mode ?? "off"}
        options={[{ value: "off", label: "Off" }, ...COMPARISON_MODES.map(({ id, label }) => ({ value: id, label }))]}
        onChange={(value) => update((w) => {
          if (value === "off") delete w.comparison;
          else w.comparison = value;
        })}
        className="w-full"
      />
      {mode !== undefined && COMPARISON_MODE_NOTES[mode] && (
        <p className="text-xs leading-snug text-zinc-500">{COMPARISON_MODE_NOTES[mode]}</p>
      )}
      {unavailable && (
        <p role="note" className="text-xs leading-snug text-amber-700">{SUPPRESSION_MESSAGES["no-current-period"]}</p>
      )}
      {paused && <p role="note" className="text-xs leading-snug text-amber-700">{paused.message}</p>}
      {mode !== undefined && widget.type === "scorecard" && (
        <SubOptions label="Comparison options">
          <Row label="Show change as" stacked>
            <Segmented
              ariaLabel="Show change as"
              value={widget.style.deltaDisplay ?? "percent"}
              options={DELTA_OPTIONS}
              onChange={(value) => update((w) => {
                if (value === "percent") delete w.style.deltaDisplay;
                else w.style.deltaDisplay = value;
              })}
            />
          </Row>
          <ToggleRow
            label="Lower is better"
            checked={widget.style.lowerIsBetter === true}
            onChange={(on) => update((w) => {
              if (on) w.style.lowerIsBetter = true;
              else delete w.style.lowerIsBetter;
            })}
          />
        </SubOptions>
      )}
      {mode !== undefined && widget.type === "table" && (
        <SubOptions label="Comparison options">
          <Row label="Columns">
            <Select<TableComparisonDisplay>
              ariaLabel="Comparison columns"
              value={widget.style.comparisonDisplay ?? "percent"}
              options={TABLE_COMPARISON_MODES}
              onChange={(value) => update((w) => {
                if (value === "percent") delete w.style.comparisonDisplay;
                else w.style.comparisonDisplay = value;
                w.query.sort = pruneHiddenComparisonSorts(w.query.sort, value);
              })}
              className="w-[156px]"
            />
          </Row>
        </SubOptions>
      )}
    </Section>
  );
}
