import { useDocumentStore } from "../../../document/store";
import type { DataWidget } from "../../../document/types";
import { DEFAULT_PIVOT_COLUMN_LIMIT, pivotColumnCount } from "../../../query/pivotQuery";
import { useUiStore } from "../../../ui/store";
import { dimensionLabel } from "../../../widgets/format";
import { Select } from "../../ui/Select";
import { Row, Section, ToggleRow } from "../controls";
import { ColumnLimitRow } from "./ColumnLimitRow";

const MAX_COLUMN_VALUES = 100;

export function PivotStyleSection({ widget }: { widget: DataWidget }) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const fields = useDocumentStore((s) => s.report.dataSources.find((d) => d.id === widget.dataSourceId)?.fields);
  const columns = pivotColumnCount(widget.query);
  const rows = widget.query.dimensions.length - columns;
  const toggle = (key: "pivotRowTotals" | "pivotColumnTotals" | "pivotSubtotals", on: boolean) =>
    updateWidget(widget.id, (w) => {
      if (on) delete w.style[key];
      else w.style[key] = false;
    });
  return (
    <Section title="Pivot table">
      {/* Row totals add up across the columns, so they need a column dimension; column totals need a row dimension. */}
      <ToggleRow label="Row totals" checked={widget.style.pivotRowTotals !== false} disabled={columns === 0} onChange={(on) => toggle("pivotRowTotals", on)} />
      <ToggleRow label="Column totals" checked={widget.style.pivotColumnTotals !== false} disabled={rows === 0} onChange={(on) => toggle("pivotColumnTotals", on)} />
      <ToggleRow label="Subtotals" checked={widget.style.pivotSubtotals !== false} disabled={rows < 2} onChange={(on) => toggle("pivotSubtotals", on)} />
      {rows > 1 && (
        <Row label="Open down to">
          <Select
            ariaLabel="Open down to"
            value={String(Math.min(widget.style.pivotExpandLevels ?? rows, rows))}
            onChange={(next) => {
              useUiStore.getState().clearPivotToggled(widget.id);
              updateWidget(widget.id, (w) => {
                if (Number(next) >= rows) delete w.style.pivotExpandLevels;
                else w.style.pivotExpandLevels = Number(next);
              });
            }}
            options={widget.query.dimensions.slice(0, rows).map((d, k) => ({
              value: String(k + 1),
              label: dimensionLabel(d, fields?.find((f) => f.id === d.fieldId) ?? null),
            }))}
          />
        </Row>
      )}
      <ColumnLimitRow
        widget={widget}
        label="Column values"
        id={`pivot-column-limit-${widget.id}`}
        max={MAX_COLUMN_VALUES}
        placeholder={DEFAULT_PIVOT_COLUMN_LIMIT}
        disabled={columns === 0}
      />
    </Section>
  );
}
