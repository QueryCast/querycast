import { useDocumentStore } from "../../document/store";
import type { DataSource, ScalarValue, DataWidget } from "../../document/types";
import { drillDepth, drillLevels } from "../../query/effectiveSpec";
import { canDrillDown } from "../../query/interaction";
import { useUiStore } from "../../ui/store";
import { formatDimensionValue } from "../../widgets/format";
import { Icon } from "../ui/Icon";

const NO_PATH: ScalarValue[] = [];

// The row is always present on drillable widgets so the chart does not jump in size on the first drill.
export function DrillCrumbs({ widget, ds, titled, name }: { widget: DataWidget; ds: DataSource | undefined; titled: boolean; name: string }) {
  const path = useUiStore((s) => s.drill[widget.id]) ?? NO_PATH;
  const drillMode = useUiStore((s) => s.drillMode.has(widget.id));
  const fiscalStart = useDocumentStore((s) => s.report.calendar?.fiscalYearStartMonth);
  const drillUp = useUiStore((s) => s.drillUp);
  const toggleDrillMode = useUiStore((s) => s.toggleDrillMode);
  const levels = drillLevels(widget);
  if (!levels) return null;
  const depth = drillDepth(widget, path);
  const canDescend = canDrillDown(widget, path);

  const crumbs = path.slice(0, depth).map((value, i) => {
    const level = levels[i]!;
    const field = ds?.fields.find((f) => f.id === level.fieldId) ?? null;
    // A level's value is a label: formatted by its field, as on the axis, not by the chart's number format.
    return { label: formatDimensionValue(value, field, level.granularity, fiscalStart), depth: i + 1 };
  });

  return (
    <div
      className={`flex h-6 shrink-0 items-center gap-1 px-3.5 text-[11px] leading-none text-[var(--qc-muted)] ${titled ? "mt-1" : "mt-2.5"}`}
    >
      <nav className="flex min-w-0 flex-1 items-center gap-1" aria-label={`${name} breadcrumb`}>
        {depth === 0 ? (
          <span className="font-semibold text-[var(--qc-text)]">All</span>
        ) : (
          <>
            <Crumb label="All" onClick={() => drillUp(widget.id, 0)} />
            {crumbs.map((c, i) => (
              <span key={c.depth} className="flex min-w-0 items-center gap-1">
                <Icon name="chevron" size={10} className="shrink-0 opacity-60" />
                {i === crumbs.length - 1 ? (
                  <span className="min-w-0 truncate font-semibold text-[var(--qc-text)]" aria-current="location">
                    {c.label}
                  </span>
                ) : (
                  <Crumb label={c.label} onClick={() => drillUp(widget.id, c.depth)} />
                )}
              </span>
            ))}
          </>
        )}
      </nav>
      {depth > 0 && (
        <button
          type="button"
          title="Up one level"
          aria-label="Drill up"
          onClick={() => drillUp(widget.id)}
          className="qc-nodrag -mr-1 flex size-6 shrink-0 items-center justify-center rounded text-[var(--qc-muted)] hover:bg-black/5 hover:text-[var(--qc-text)]"
        >
          <Icon name="arrowUp" size={13} />
        </button>
      )}
      <button
        type="button"
        title="Drill down: click a value to go one level deeper"
        aria-pressed={canDescend && drillMode}
        disabled={!canDescend}
        onClick={() => toggleDrillMode(widget.id)}
        className="qc-nodrag flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded border border-[var(--qc-border)] px-1.5 font-medium hover:bg-black/5 aria-pressed:border-indigo-200 aria-pressed:bg-indigo-100 aria-pressed:text-indigo-800 disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
      >
        <Icon name="drill" size={12} />
        Drill
      </button>
    </div>
  );
}

function Crumb({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="qc-nodrag inline-flex h-6 max-w-[10em] shrink-0 items-center truncate rounded px-0.5 hover:bg-black/5 hover:text-[var(--qc-text)]">
      {label}
    </button>
  );
}
