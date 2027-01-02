import { isDataWidget, resolvePage } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import type { DataSource, DataWidget, Page } from "../../document/types";
import { isControlType } from "../../query/interaction";
import { useUiStore } from "../../ui/store";
import { canReceiveControlFilter, isFilteringControl, widgetIcon, widgetTypeLabel } from "../../widgets/meta";
import { autoTitle } from "../../widgets/title";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Select } from "../ui/Select";
import { Section } from "./controls";

type ScopeMode = "all" | "selected";

function targetLabel(widget: DataWidget, ds: DataSource | undefined): string {
  const custom = widget.style.title?.trim();
  if (custom) return custom;
  if (isControlType(widget.type)) {
    const field = ds?.fields.find((f) => f.id === widget.query.dimensions[0]?.fieldId);
    return field?.name || widgetTypeLabel(widget.type);
  }
  return autoTitle(widget, ds?.fields ?? []);
}

function byReadingOrder(a: DataWidget, b: DataWidget): number {
  return a.layout.y - b.layout.y || a.layout.x - b.layout.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

type PageGroup = { page: Page; current: boolean; targets: DataWidget[] };

function eligibleGroups(pages: Page[], currentPageId: string, control: DataWidget): PageGroup[] {
  const groups: PageGroup[] = [];
  for (const page of pages) {
    const targets = page.widgets
      .filter(
        (w): w is DataWidget =>
          isDataWidget(w) &&
          w.id !== control.id &&
          w.dataSourceId === control.dataSourceId &&
          canReceiveControlFilter(w.type),
      )
      .sort(byReadingOrder);
    if (targets.length > 0) groups.push({ page, current: page.id === currentPageId, targets });
  }
  return groups;
}

export function AppliesToSection({ widget, ds }: { widget: DataWidget; ds: DataSource | undefined }) {
  const pages = useDocumentStore((s) => s.report.pages);
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  const activePageId = useUiStore((s) => s.activePageId);

  if (!isFilteringControl(widget.type)) return null;

  const currentPage = resolvePage(pages, activePageId);
  const isScoped = widget.targetWidgetIds !== undefined;
  const selectedIds = new Set(widget.targetWidgetIds ?? []);
  const groups = eligibleGroups(pages, currentPage.id, widget);
  const allTargets = groups.flatMap((g) => g.targets);
  const hasControlTargets = allTargets.some((t) => isControlType(t.type));
  const selectedCount = allTargets.filter((t) => selectedIds.has(t.id)).length;
  const allSelected = allTargets.length > 0 && selectedCount === allTargets.length;
  const multiPage = pages.length > 1;
  const noun = hasControlTargets
    ? allTargets.length === 1
      ? "widget"
      : "widgets"
    : allTargets.length === 1
      ? "chart"
      : "charts";

  const setMode = (mode: ScopeMode) => {
    if (mode === "all" && !isScoped) return;
    if (mode === "selected" && isScoped) return;
    updateWidget(widget.id, (w) => {
      if (mode === "all") delete w.targetWidgetIds;
      else w.targetWidgetIds = [];
    });
  };

  const toggleTarget = (targetId: string) => {
    updateWidget(widget.id, (w) => {
      const next = new Set(w.targetWidgetIds ?? []);
      if (next.has(targetId)) next.delete(targetId);
      else next.add(targetId);
      w.targetWidgetIds = allTargets.map((t) => t.id).filter((id) => next.has(id));
    });
  };

  const selectAll = () => {
    updateWidget(widget.id, (w) => {
      w.targetWidgetIds = allTargets.map((t) => t.id);
    });
  };

  const clearAll = () => {
    updateWidget(widget.id, (w) => {
      w.targetWidgetIds = [];
    });
  };

  return (
    <Section
      title="Applies to"
      action={
        isScoped && allTargets.length > 0 ? (
          <Button variant="ghost" size="sm" onClick={allSelected ? clearAll : selectAll}>
            {allSelected ? "Clear" : "Select all"}
          </Button>
        ) : undefined
      }
    >
      <Select<ScopeMode>
        ariaLabel="Applies to"
        value={isScoped ? "selected" : "all"}
        onChange={setMode}
        className="w-full"
        options={[
          { value: "all", label: "All charts on this data source" },
          { value: "selected", label: "Only selected charts" },
        ]}
      />
      {!isScoped ? (
        <p className="text-xs leading-snug text-muted-foreground">Filters every chart and control on this data source.</p>
      ) : allTargets.length === 0 ? (
        <p className="text-xs leading-snug text-muted-foreground">No charts on this data source yet. Add a chart, then select it here.</p>
      ) : (
        <>
          <div
            role="group"
            aria-label="Charts this control applies to"
            className="max-h-56 overflow-y-auto rounded-md border border-border bg-background"
          >
            {groups.map((group) => (
              <div key={group.page.id}>
                {multiPage && (
                  <div className="border-b border-border-subtle bg-canvas px-2 py-1 text-[11px] font-medium text-muted-foreground">
                    <span>{group.page.name}</span>
                    {group.current && <span className="text-subtle-foreground"> · this page</span>}
                  </div>
                )}
                <ul className="flex flex-col divide-y divide-border-subtle">
                  {group.targets.map((target) => {
                    const checked = selectedIds.has(target.id);
                    const label = targetLabel(target, ds);
                    const isCtrl = isControlType(target.type);
                    return (
                      <li key={target.id}>
                        <button
                          type="button"
                          aria-pressed={checked}
                          onClick={() => toggleTarget(target.id)}
                          className={`flex h-8 w-full min-w-0 items-center gap-2 px-2 text-left text-xs transition-colors ${
                            checked ? "bg-primary-subtle/60 hover:bg-primary-subtle" : "hover:bg-canvas"
                          }`}
                        >
                          <span
                            aria-hidden
                            className={`flex size-3.5 shrink-0 items-center justify-center rounded-[3px] border ${
                              checked
                                ? "border-primary bg-primary text-primary-foreground"
                                : "border-border-strong bg-background"
                            }`}
                          >
                            {checked && <Icon name="check" size={10} />}
                          </span>
                          <Icon name={widgetIcon(target.type)} size={13} className="shrink-0 text-subtle-foreground" />
                          <span className="min-w-0 flex-1 truncate text-control-foreground" title={label}>
                            {label}
                          </span>
                          {isCtrl && <span className="shrink-0 text-[11px] text-subtle-foreground">Control</span>}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
          <p className="text-xs leading-snug text-muted-foreground">
            Applies to {selectedCount} of {allTargets.length} {noun}. New charts aren&apos;t added automatically.
          </p>
        </>
      )}
    </Section>
  );
}
