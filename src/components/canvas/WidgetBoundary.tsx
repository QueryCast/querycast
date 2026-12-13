import type { ReactNode } from "react";
import { useDataStatus } from "../../data/status";
import { findWidget, isDataWidget } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import { useUiStore } from "../../ui/store";
import { isChartType } from "../../widgets/meta";
import { ErrorBoundary } from "../ErrorBoundary";
import { CrashState } from "./WidgetStates";

// Sits inside the grid cell, so a widget that can't render can still be selected, moved, deleted and undone.
export function WidgetBoundary({ id, children }: { id: string; children: ReactNode }) {
  const widget = useDocumentStore((s) => findWidget(s.report, id));
  const dataSourceId = widget && isDataWidget(widget) ? widget.dataSourceId : undefined;
  const ds = useDocumentStore((s) => s.report.dataSources.find((d) => d.id === dataSourceId));
  const dataVersion = useDataStatus((s) => (dataSourceId ? s.versions[dataSourceId] : undefined));
  const theme = useDocumentStore((s) => s.report.theme);
  const filters = useUiStore((s) => s.filters);
  const parameters = useUiStore((s) => s.parameters);
  const drill = useUiStore((s) => s.drill[id]);
  return (
    <ErrorBoundary
      resetKeys={[widget, ds, theme, dataVersion, filters, parameters, drill]}
      fallback={(retry) => <WidgetCrash id={id} onRetry={retry} />}
    >
      {children}
    </ErrorBoundary>
  );
}

function WidgetCrash({ id, onRetry }: { id: string; onRetry: () => void }) {
  const noun = useDocumentStore((s) => {
    const w = findWidget(s.report, id);
    return !w || !isDataWidget(w) ? "widget" : isChartType(w.type) ? "chart" : "control";
  });
  const locked = useDocumentStore((s) => Boolean(findWidget(s.report, id)?.locked));
  const selected = useUiStore((s) => s.selectedWidgetIds.includes(id));
  const editing = useUiStore((s) => s.mode === "edit");
  return (
    <div
      className={`qc-card ${editing && !locked ? "qc-drag" : ""}`}
      data-selected={selected || undefined}
      data-editing={editing || undefined}
      data-testid="widget-crash"
    >
      <CrashState noun={noun} editing={editing} onRetry={onRetry} />
    </div>
  );
}
