import { isControlType } from "../query/interaction";
import { sameValue } from "./history";
import { isDataWidget } from "./selectors";
import type { MergeConflict } from "./merge";
import type { Report, Widget } from "./types";

type Counted = { id: string; noun: string; value: unknown };

const nounOf = (widget: Widget) => (isDataWidget(widget) ? (isControlType(widget.type) ? "control" : "chart") : widget.kind === "text" ? "text block" : widget.kind);

const partsOf = (report: Report): Counted[] => [
  ...report.dataSources.map((ds) => ({ id: `source:${ds.id}`, noun: "data source", value: ds })),
  ...report.pages.map(({ widgets: _widgets, ...page }) => ({ id: `page:${page.id}`, noun: "page", value: page })),
  ...report.pages.flatMap((page) => page.widgets.map((widget) => ({ id: `widget:${widget.id}`, noun: nounOf(widget), value: { page: page.id, widget } }))),
  ...(report.filters ?? []).map((filter) => ({ id: `filter:${filter.id}`, noun: "filter", value: filter })),
  ...(report.namedPeriods ?? []).map((period) => ({ id: `period:${period.id}`, noun: "named period", value: period })),
];

const joined = (items: readonly string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

function counts(parts: readonly Counted[]): string {
  const byNoun = new Map<string, number>();
  for (const { noun } of parts) byNoun.set(noun, (byNoun.get(noun) ?? 0) + 1);
  return joined([...byNoun].map(([noun, count]) => `${count} ${noun}${count === 1 ? "" : "s"}`));
}

/** What someone reads before they undo or apply it, such as "Added 2 charts and removed 1 page". */
export function describeChange(before: Report, after: Report): string {
  const old = new Map(partsOf(before).map((part) => [part.id, part]));
  const now = partsOf(after);
  const kept = new Set(now.map((part) => part.id));
  const pageIds = (report: Report, other: Report) => report.pages.map(({ id }) => id).filter((id) => other.pages.some((page) => page.id === id));
  const settings = [
    ...(before.name !== after.name ? ["the name"] : []),
    ...(sameValue(before.theme, after.theme) ? [] : ["the theme"]),
    ...(sameValue(pageIds(before, after), pageIds(after, before)) ? [] : ["the order of the pages"]),
    ...(sameValue([before.layout, before.calendar, before.filterIds], [after.layout, after.calendar, after.filterIds]) ? [] : ["the report settings"]),
  ];
  const changed = joined([counts(now.filter((part) => old.has(part.id) && !sameValue(old.get(part.id)!.value, part.value))), ...settings].filter(Boolean));
  const clauses = [
    ["added", counts(now.filter((part) => !old.has(part.id)))],
    ["changed", changed],
    ["removed", counts([...old.values()].filter((part) => !kept.has(part.id)))],
  ].filter(([, what]) => what);
  const sentence = joined(clauses.map(([verb, what]) => `${verb} ${what}`));
  return sentence ? sentence.charAt(0).toUpperCase() + sentence.slice(1) : "Changed nothing";
}

const SETTINGS: Record<string, string> = {
  name: "The report's name",
  theme: "The report's theme",
  layout: "The report's layout",
  calendar: "The report's calendar",
  pageOrder: "The order of the pages",
  filters: "A saved filter",
  namedPeriods: "A named period",
};

/** Names what two people changed differently, for the one who has to choose. */
export function describeConflicts(conflicts: readonly MergeConflict[], reports: readonly Report[]): string[] {
  const named = ({ kind, id }: MergeConflict): string => {
    for (const report of reports) {
      if (kind === "page") {
        const page = report.pages.find((candidate) => candidate.id === id);
        if (page) return `The page "${page.name}"`;
      }
      if (kind === "source") {
        const source = report.dataSources.find((candidate) => candidate.id === id);
        if (source) return `The data source "${source.name}"`;
      }
      if (kind === "widget") {
        const page = report.pages.find((candidate) => candidate.widgets.some((widget) => widget.id === id));
        const widget = page?.widgets.find((candidate) => candidate.id === id);
        if (widget) return `${isDataWidget(widget) && widget.style.title ? `The ${nounOf(widget)} "${widget.style.title}"` : `A ${nounOf(widget)}`} on ${page!.name}`;
      }
    }
    return SETTINGS[id] ?? "The report's settings";
  };
  return [...new Set(conflicts.map(named))];
}
