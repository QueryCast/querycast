import type { DataSource } from "../../document/types";
import { displayFormula, isAggregatedField } from "../../query/formula";
import { useParseStats } from "../../hooks/useTypedTableInfo";
import { FIELD_GRID, FieldRow } from "./FieldRow";

const HEAD = "text-[11px] font-semibold uppercase tracking-wider text-zinc-500";

export function FieldTable({ ds }: { ds: DataSource }) {
  const stats = useParseStats(ds);
  return (
    <div>
      <div className={`hidden ${FIELD_GRID} sticky top-0 z-10 border-b border-zinc-200 bg-zinc-50/95 px-4 py-2 backdrop-blur`}>
        <span className={HEAD}>Column</span>
        <span className={HEAD}>Display name</span>
        <span className={HEAD}>Type</span>
        <span className={HEAD}>Role</span>
        <span className={HEAD}>Format</span>
      </div>
      {ds.fields.map((f) => {
        let formula = f.formula;
        if (formula !== undefined) {
          try {
            formula = displayFormula(formula, ds.fields, ds.parameters);
          } catch {
            // The widget surfaces positioned errors from invalid imported formulas.
          }
        }
        const s = stats?.[f.id];
        const unparsed = s ? Math.max(0, s.nonNullRaw - s.nonNullTyped) : 0;
        return <FieldRow key={f.id} ds={ds} field={f} formula={formula} aggregated={isAggregatedField(f, ds.fields, ds.parameters)} unparsed={unparsed} />;
      })}
    </div>
  );
}
