import { resolvePage } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import type { DataWidget, Page } from "../../document/types";
import { useUiStore } from "../../ui/store";
import { setShowOnEveryPage } from "../../widgets/actions";
import { canBeReportControl } from "../../widgets/meta";
import { isHiddenOnPage, placeReportControls, reportControlHiddenReason, type ReportControlPlacement } from "../../widgets/reportControls";
import { Icon } from "../ui/Icon";
import { Section, ToggleRow } from "./controls";

type PageStatus = { label: string; tone: "muted" | "accent" | "warn"; title?: string };

function statusFor(hidden: boolean, placement: ReportControlPlacement | undefined, unusedReason: string | null): PageStatus {
  if (hidden) return { label: "Hidden", tone: "muted" };
  if (placement === "fallback") return { label: "Nearest free spot", tone: "warn", title: "Its usual spot is taken by this page's widgets" };
  if (placement === "page") return { label: "Moved here", tone: "accent", title: "Moved on this page only" };
  if (unusedReason) return { label: "Not used", tone: "muted", title: unusedReason };
  return { label: "Usual spot", tone: "muted" };
}

const TONE: Record<PageStatus["tone"], string> = {
  muted: "text-zinc-400",
  accent: "text-indigo-600",
  warn: "text-amber-600",
};

function placementsByPage(pages: Page[], controlId: string): Map<string, ReportControlPlacement> {
  const m = new Map<string, ReportControlPlacement>();
  for (const p of pages) {
    const placed = placeReportControls({ pages }, p).find((c) => c.control.id === controlId);
    if (placed) m.set(p.id, placed.placement);
  }
  return m;
}

export function PagesSection({ widget }: { widget: DataWidget }) {
  const pages = useDocumentStore((s) => s.report.pages);
  const setHidden = useDocumentStore((s) => s.setReportControlHidden);
  const resetLayout = useDocumentStore((s) => s.resetReportControlLayout);
  const activePageId = useUiStore((s) => s.activePageId);
  const page = resolvePage(pages, activePageId);
  const on = Boolean(widget.reportControl);
  const placements = on ? placementsByPage(pages, widget.id) : new Map<string, ReportControlPlacement>();
  if (!canBeReportControl(widget.type)) return null;
  const hiddenCount = widget.hiddenPageIds?.length ?? 0;
  const here = placements.get(page.id);
  // `here` is undefined when it's off or hidden on this page.
  const note =
    here === "fallback"
      ? "Its usual spot is taken on this page, so it sits in the nearest free spot. Moving it here moves it on this page only."
      : here === "page"
        ? "Moved on this page only. Moving it back to its usual spot moves it on every page again."
        : here
          ? reportControlHiddenReason(widget, page)
          : null;

  return (
    <Section title="Pages">
      <ToggleRow label="Show on every page" checked={on} onChange={(v) => setShowOnEveryPage(widget.id, v)} />
      {!on && <p className="text-xs leading-snug text-zinc-500">Draws this control at the same spot on every page.</p>}
      {on && pages.length > 1 && (
        <ul
          role="group"
          aria-label="Pages this control shows on"
          className="flex flex-col divide-y divide-zinc-100 overflow-hidden rounded-md border border-zinc-200"
        >
          {pages.map((p) => {
            const shown = !isHiddenOnPage(widget, p.id);
            const last = shown && hiddenCount >= pages.length - 1;
            const current = p.id === page.id;
            const status = statusFor(!shown, placements.get(p.id), shown ? reportControlHiddenReason(widget, p) : null);
            return (
              <li key={p.id} className={`flex items-center ${current ? "bg-indigo-50/60" : ""}`}>
                <button
                  type="button"
                  aria-pressed={shown}
                  disabled={last}
                  title={last ? "It must show on at least one page" : undefined}
                  onClick={() => setHidden(widget.id, p.id, shown)}
                  className={`flex h-8 min-w-0 flex-1 items-center gap-2 px-2 text-left text-xs ${
                    last ? "cursor-default" : "hover:bg-zinc-50"
                  }`}
                >
                  <span
                    aria-hidden
                    className={`flex size-3.5 shrink-0 items-center justify-center rounded-[3px] border ${
                      shown ? "border-indigo-600 bg-indigo-600 text-white" : "border-zinc-300 bg-white"
                    } ${last ? "opacity-50" : ""}`}
                  >
                    {shown && <Icon name="check" size={10} />}
                  </span>
                  <span className={`truncate ${shown ? "text-zinc-800" : "text-zinc-400"}`}>{p.name}</span>
                  {current && <span className="shrink-0 text-[11px] text-zinc-400">· this page</span>}
                  <span className={`ml-auto shrink-0 text-[11px] ${TONE[status.tone]}`} title={status.title}>
                    {status.label}
                  </span>
                </button>
                {placements.get(p.id) === "page" && shown && (
                  <button
                    type="button"
                    aria-label={`Use usual spot on ${p.name}`}
                    title="Use usual spot"
                    onClick={() => resetLayout(widget.id, p.id)}
                    className="mr-1 flex size-6 shrink-0 items-center justify-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-indigo-600"
                  >
                    <Icon name="undo" size={12} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {on && pages.length > 1 && (
        <p className="text-xs leading-snug text-zinc-500">
          Shown on {pages.length - hiddenCount} of {pages.length} pages.{" "}
          {widget.targetWidgetIds !== undefined
            ? "Its value still applies to its selected charts on other pages."
            : "Its value filters every page either way."}
        </p>
      )}
      {note && <p className="text-xs leading-snug text-zinc-500">{note}</p>}
    </Section>
  );
}
