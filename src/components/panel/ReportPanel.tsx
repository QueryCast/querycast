import { useState } from "react";
import { resolvePage } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import { themes } from "../../document/themes";
import type { PageNavigation, WeekStart } from "../../document/types";
import { useToday } from "../../hooks/useUntracked";
import { resolveCalendar } from "../../query/calendar";
import { useUiStore } from "../../ui/store";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Select } from "../ui/Select";
import { PAGE_MAX_WIDTH } from "../../widgets/responsive";
import { FilterList } from "../filters/FilterList";
import { ManageFilters } from "../filters/ManageFilters";
import { NamedPeriodsSection } from "./NamedPeriodsSection";
import { Row, Section, Segmented, TextInput } from "./controls";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

const SHORT_MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

const MONTH_OPTIONS = MONTHS.map((label, i) => ({ value: String(i + 1), label }));

const WEEK_START_OPTIONS: { value: WeekStart; label: string }[] = [
  { value: "monday", label: "Monday" },
  { value: "sunday", label: "Sunday" },
  { value: "saturday", label: "Saturday" },
];

const NAVIGATION_OPTIONS: { value: PageNavigation; label: string }[] = [
  { value: "tabs", label: "Tabs" },
  { value: "top", label: "Top" },
  { value: "left", label: "Left" },
  { value: "hidden", label: "Hidden" },
];

const NAVIGATION_HINTS: Record<PageNavigation, string> = {
  tabs: "Shown as tabs along the bottom in view mode.",
  top: "Shown as tabs above the page in view mode.",
  left: "Shown as a sidebar beside the page in view mode.",
  hidden: "Page navigation is hidden in view mode.",
};

function utcOffsetLabel(timeZone: string, now: Date): string {
  try {
    const raw = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
      .formatToParts(now)
      .find((p) => p.type === "timeZoneName")?.value;
    if (!raw || raw === "GMT") return "UTC+00:00";
    return raw.replace(/^GMT/, "UTC");
  } catch {
    return "UTC+00:00";
  }
}

function supportedTimeZones(): string[] {
  const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const seen = new Set<string>(["UTC"]);
  const out = ["UTC"];
  for (const z of zones) {
    if (!seen.has(z)) {
      seen.add(z);
      out.push(z);
    }
  }
  return out;
}

export function ReportPanel() {
  const name = useDocumentStore((s) => s.report.name);
  const setReportName = useDocumentStore((s) => s.setReportName);
  const canManage = useUiStore((s) => s.canManage);
  const theme = useDocumentStore((s) => s.report.theme);
  const setTheme = useDocumentStore((s) => s.setTheme);
  const activePageId = useUiStore((s) => s.activePageId);
  const page = useDocumentStore((s) => resolvePage(s.report.pages, activePageId));
  const renamePage = useDocumentStore((s) => s.renamePage);
  const pageWidth = useDocumentStore((s) => s.report.layout?.width ?? "fixed");
  const setPageWidth = useDocumentStore((s) => s.setPageWidth);
  const navigation = useDocumentStore((s) => s.report.layout?.navigation ?? "tabs");
  const setNavigation = useDocumentStore((s) => s.setNavigation);
  const savedCalendar = useDocumentStore((s) => s.report.calendar);
  const setCalendar = useDocumentStore((s) => s.setCalendar);
  const hasSources = useDocumentStore((s) => s.report.dataSources.length > 0);
  const [now] = useState(() => new Date());

  const calendar = resolveCalendar({ calendar: savedCalendar });
  const today = useToday(calendar.timeZone);
  const zones = supportedTimeZones();
  const timeZoneOptions = (zones.includes(calendar.timeZone) ? zones : [calendar.timeZone, ...zones]).map((tz) => ({
    value: tz,
    label: tz,
    hint: utcOffsetLabel(tz, now),
  }));

  const fyStart = calendar.fiscalYearStartMonth;
  const fyYear = Number(today.slice(0, 4));

  return (
    <>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-100 px-3">
        <Icon name="sliders" size={16} className="text-zinc-500" />
        <span className="text-[13px] font-semibold text-zinc-900">Report</span>
      </div>
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        <p className="border-b border-zinc-100 px-3 py-2.5 text-xs leading-relaxed text-zinc-500">
          Settings for the whole report. Select a widget on the page to edit its data and style.
        </p>
        <Section title="General">
          <Row label="Name" stacked htmlFor="report-name-panel">
            <TextInput
              id="report-name-panel"
              value={name}
              readOnly={!canManage}
              title={canManage ? undefined : "Shared with you: only its owner can rename it"}
              className={canManage ? "" : "border-zinc-200 bg-zinc-50 text-zinc-500 hover:border-zinc-200 focus:border-zinc-200 focus:ring-0"}
              onChange={(e) => setReportName(e.target.value)}
            />
          </Row>
          <Row label="Page" stacked htmlFor="page-name-panel">
            <TextInput id="page-name-panel" value={page.name} onChange={(e) => renamePage(page.id, e.target.value)} />
          </Row>
        </Section>
        <Section title="Layout">
          <Row label="Page width" stacked>
            <Segmented
              ariaLabel="Page width"
              value={pageWidth}
              onChange={setPageWidth}
              options={[
                { value: "fixed", label: "Fixed" },
                { value: "full", label: "Full width" },
              ]}
            />
          </Row>
          <p className="text-xs leading-relaxed text-zinc-400">
            {pageWidth === "fixed"
              ? `The page is centred and capped at ${PAGE_MAX_WIDTH} px on wide screens.`
              : "The page stretches to fill the window, however wide."}{" "}
            Narrower windows reflow automatically.
          </p>
          <Row label="Page navigation" stacked>
            <Segmented
              ariaLabel="Page navigation"
              value={navigation}
              onChange={setNavigation}
              options={NAVIGATION_OPTIONS}
            />
          </Row>
          <p className="text-xs leading-relaxed text-zinc-400">{NAVIGATION_HINTS[navigation]}</p>
        </Section>
        <Section title="Calendar">
          <Row label="Fiscal year starts" stacked>
            <Select
              ariaLabel="Fiscal year starts"
              value={String(fyStart)}
              onChange={(v) => setCalendar({ fiscalYearStartMonth: Number(v) })}
              options={MONTH_OPTIONS}
              className="w-full"
            />
          </Row>
          <Row label="Week starts on" stacked>
            <Segmented
              ariaLabel="Week starts on"
              value={calendar.weekStart}
              onChange={(weekStart) => setCalendar({ weekStart })}
              options={WEEK_START_OPTIONS}
            />
          </Row>
          <Row label="Time zone" stacked>
            <Select
              ariaLabel="Time zone"
              value={calendar.timeZone}
              onChange={(timeZone) => setCalendar({ timeZone })}
              options={timeZoneOptions}
              searchable
              searchPlaceholder="Search time zones…"
              renderValue={(o) => {
                const text = o.hint ? `${o.label} (${o.hint})` : o.label;
                return (
                  <span className="min-w-0 flex-1 truncate text-zinc-800" title={text}>
                    {text}
                  </span>
                );
              }}
              className="w-full"
            />
          </Row>
          <p className="text-xs leading-relaxed text-zinc-400">
            Relative date ranges count from today in this time zone.
            {fyStart > 1 &&
              ` Fiscal years are named by the year they end in (FY${fyYear} = ${SHORT_MONTHS[fyStart - 1]} ${fyYear - 1} – ${SHORT_MONTHS[fyStart - 2]} ${fyYear}).`}
          </p>
        </Section>
        <NamedPeriodsSection />
        {hasSources && (
          <>
            <Section title="Page filters">
              <FilterList target={{ level: "page", pageId: page.id }} />
            </Section>
            <Section title="Report filters">
              <FilterList target={{ level: "report" }} />
            </Section>
            <Section title="Manage filters">
              <ManageFilters />
            </Section>
          </>
        )}
        <Section title="Theme">
          <div role="group" aria-label="Theme" className="space-y-1.5">
            {themes.map((option) => (
              <Button
                key={option.id}
                aria-pressed={theme.id === option.id}
                variant="option"
                size="lg"
                className="w-full"
                onClick={() => setTheme(option)}
              >
                <span className="flex w-full items-center justify-between">
                  <span>{option.name}</span>
                  <span className="flex gap-1" aria-hidden>
                    {option.palette.slice(0, 5).map((color) => (
                      <span key={color} className="size-3 rounded-full" style={{ background: color }} />
                    ))}
                  </span>
                </span>
              </Button>
            ))}
          </div>
        </Section>
      </div>
    </>
  );
}
