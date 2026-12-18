import { use } from "react";
import { findDataWidget } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import { hasOptionalMetrics } from "../../query/optionalMetrics";
import { PrintTheme } from "../../ui/print";
import { useUiStore } from "../../ui/store";
import { isChartType } from "../../widgets/meta";
import { autoTitle } from "../../widgets/title";
import { ControlContent } from "../controls/ControlContent";
import { DownloadDataButton } from "./DownloadDataButton";
import { ViewDataButton } from "./ViewDataDialog";
import { DrillCrumbs } from "./DrillCrumbs";
import { MetricPicker } from "./MetricPicker";
import { WidgetContent } from "./WidgetContent";

// Selects only its own widget and takes only the id, so React Compiler reuses its element and editing or dragging another
// widget never re-renders it.
export function WidgetFrame({ id }: { id: string }) {
  const widget = useDocumentStore((s) => findDataWidget(s.report, id));
  const ds = useDocumentStore((s) => s.report.dataSources.find((d) => d.id === widget?.dataSourceId));
  const printTheme = use(PrintTheme);
  const reportTheme = useDocumentStore((s) => s.report.theme);
  const theme = printTheme ?? reportTheme;
  const selected = useUiStore((s) => s.selectedWidgetIds.includes(id)) && !printTheme;
  const editing = useUiStore((s) => s.mode === "edit") && !printTheme;
  if (!widget) return null;
  const draggable = editing && !widget.locked;

  if (!isChartType(widget.type)) {
    return (
      <div className={`qc-card ${draggable ? "qc-drag" : ""}`} data-selected={selected || undefined} data-editing={editing || undefined} data-control={widget.type}>
        <ControlContent widget={widget} ds={ds} />
      </div>
    );
  }

  const showTitle = widget.style.showTitle !== false;
  const name = widget.style.title?.trim() || autoTitle(widget, ds?.fields ?? []);
  const title = showTitle ? name : "";
  const showMetricPicker = hasOptionalMetrics(widget);

  return (
    <div
      role="figure"
      aria-label={name}
      className={`group qc-card ${draggable ? "qc-drag" : ""}`}
      data-selected={selected || undefined}
      data-editing={editing || undefined}
    >
      {showTitle && showMetricPicker ? (
        <div className="flex shrink-0 items-center gap-1 pl-3.5 pr-2 pt-[11px]">
          <div className="qc-card-title min-w-0 flex-1" style={{ padding: 0 }} title={title}>
            {title}
          </div>
          <span className="-my-1 flex">
            <ViewDataButton widget={widget} ds={ds} />
            <DownloadDataButton widget={widget} ds={ds} />
            <MetricPicker widget={widget} ds={ds} />
          </span>
        </div>
      ) : (
        <>
          {showTitle && (
            <div className="qc-card-title" title={title}>
              {title}
            </div>
          )}
          <div className="pointer-events-none absolute right-1.5 top-1.5 z-10 flex">
            <ViewDataButton widget={widget} ds={ds} floating />
            <DownloadDataButton widget={widget} ds={ds} floating />
            {showMetricPicker && (
              <span className="pointer-events-auto flex">
                <MetricPicker widget={widget} ds={ds} floating />
              </span>
            )}
          </div>
        </>
      )}
      <DrillCrumbs widget={widget} ds={ds} titled={showTitle} name={name} />
      <div className={`min-h-0 flex-1 px-3.5 ${showTitle || widget.drill ? "pb-3 pt-1" : "py-3"}`}>
        <WidgetContent widget={widget} ds={ds} theme={theme} title={name} />
      </div>
    </div>
  );
}
