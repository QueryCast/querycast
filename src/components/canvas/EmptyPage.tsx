import type { ChartType } from "../../document/types";
import { insertChart } from "../../widgets/actions";
import { CHART_META } from "../../widgets/meta";
import { Icon } from "../ui/Icon";
import { openAddMenu } from "./AddChartMenu";

const STARTERS: ChartType[] = ["scorecard", "table", "bar", "line", "area", "pie", "combo"];

const TILE =
  "group flex flex-col items-center gap-1.5 whitespace-nowrap rounded-lg border border-[var(--qc-border)] px-1 py-2.5 text-[12px] text-[var(--qc-muted)] transition-colors hover:border-indigo-400 hover:bg-indigo-50 hover:text-indigo-700";

export function EmptyPage() {
  return (
    <div className="pointer-events-none absolute inset-x-3 top-16 z-10 flex justify-center sm:inset-x-6">
      <div className="pointer-events-auto w-full max-w-md rounded-xl border border-[var(--qc-border)] bg-[var(--qc-surface)] p-4 text-center shadow-sm sm:p-5">
        <div className="text-sm font-semibold text-[var(--qc-text)]">Add your first chart</div>
        <p className="mt-1 text-[13px] text-[var(--qc-muted)]">Pick a chart to place on this page, or drag a field from Data onto it.</p>
        <div className="mt-4 grid grid-cols-4 gap-2">
          {STARTERS.map((t) => (
            <button key={t} type="button" onClick={() => void insertChart(t)} className={TILE}>
              <Icon name={CHART_META[t].icon} size={20} />
              {CHART_META[t].label.replace(" chart", "")}
            </button>
          ))}
          <button type="button" onClick={openAddMenu} className={TILE}>
            <Icon name="more" size={20} />
            All charts
          </button>
        </div>
      </div>
    </div>
  );
}
