import { use, useEffect, useEffectEvent, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useLiveQuery } from "../../data/liveQuery";
import { useDataStatus } from "../../data/status";
import { isLiveSource, type ActiveFilter, type DataSource, type DataWidget, type DimensionRef, type Field, type ParameterState, type QuerySpec, type ScalarValue, type Theme } from "../../document/types";
import { useElementSize } from "../../hooks/useElementSize";
import { useQueryBundle } from "../../hooks/useQueryBundle";
import { useDocumentStore } from "../../document/store";
import { useSavedFilters } from "../../hooks/useSavedFilters";
import { useSourceRequest } from "../../hooks/useSourceRequest";
import { sqlSourceFor } from "../../hooks/useSqlSource";
import { useToday } from "../../hooks/useUntracked";
import { resolveCalendar, toIsoDate } from "../../query/calendar";
import { crossFilterKey } from "../../query/effectiveSpec";
import { clickAction, elementMenuActions, nextSelection } from "../../query/interaction";
import type { ComparisonStatus } from "../../query/comparisonSpec";
import {
  liveWidgetBaseKey,
  mergeLiveWidgetResults,
  projectWidgetForQuery,
  scopeWidgetInteraction,
  selectSparklineOnlyKeys,
  type LiveRangeRequest,
  type LiveWidgetQueryRequest,
} from "../../query/liveProtocol";
import type { QueryResult } from "../../query/result";
import { planWidget } from "../../query/widgetData";
import type { DateRangeAnchors } from "../../query/widgetDateRange";
import type { ChartQueryBundle, SparklineMeta } from "../../query/widgetQueryBundle";
import { drillIntoElement, filterByBreakdown, filterByElement, handleElementClick, handleTableSort } from "../../ui/interaction";
import { PrintTheme } from "../../ui/print";
import { sendsDraftQueries, useUiStore } from "../../ui/store";
import { formatDimensionValue, isCount, metricLabel } from "../../widgets/format";
import { canShowSparkline } from "../../widgets/charts/sparkline";
import { chartSummary } from "../../widgets/chartSummary";
import { CHART_META, isChartType } from "../../widgets/meta";
import { RENDERERS } from "../../widgets/registry";
import { specIssue } from "../../widgets/spec";
import { createLatLongField, offersLatLongSetup } from "../panel/GeoLocationHelper";
import { ElementContextMenu, type ElementMenuItem } from "./ElementContextMenu";
import { Skeleton } from "../../widgets/charts/Skeleton";
import { EmptyState, ErrorState, UnavailableState } from "./WidgetStates";

// Clicks and control changes only coalesce updates made in the same task: a frame-long wait left the worker idle.
const CONFIG_DEBOUNCE_MS = 150;
const INTERACTION_DEBOUNCE_MS = 0;
/** Longer than this, the newest question is asked without waiting for the answer to an older one. */
const MAX_BEHIND_MS = 1000;
const EMPTY: never[] = [];
const NO_PARAMETERS: ParameterState = {};
const OFF: ComparisonStatus = { state: "off" };

type Snapshot = {
  /** The widget with its *effective* spec (drilled dimension), so renderers format d0 like the query returned it. */
  widget: DataWidget;
  queries: ChartQueryBundle<string> | null;
  /** Live sources: canonical key of the unanchored widget request that produced `results`. */
  baseLiveKey?: string;
  /** Live sources: true once `results` was completed via a sparkline-only (`onlyKeys`) follow-up request. */
  usedSparklineOnlyKeys?: boolean;
  results: ChartQueryBundle<QueryResult>;
  comparisonStatus: ComparisonStatus;
  sparklineMeta?: SparklineMeta;
  dimensionFields: (Field | null)[];
  metricFields: (Field | null)[];
  metricLabels: string[];
};

function onlyAddsSparkline(shown: ChartQueryBundle<string> | null | undefined, next: ChartQueryBundle<string>): boolean {
  return shown !== null && shown !== undefined && shown.sparkline === undefined && next.sparkline !== undefined &&
    shown.main === next.main && shown.comparison === next.comparison && shown.totals === next.totals && shown.rowCount === next.rowCount;
}

function describeQuery(query: QuerySpec, fields: Field[]) {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const dimensionFields = query.dimensions.map((d) => byId.get(d.fieldId) ?? null);
  const metricFields = query.metrics.map((m) => {
    const field = m.fieldId === "*" ? null : (byId.get(m.fieldId) ?? null);
    // A count is a number, even of a boolean field.
    return field?.type === "boolean" && isCount(m) ? { ...field, type: "number" as const } : field;
  });
  const metricLabels = query.metrics.map((m, i) => metricLabel(m, metricFields[i] ?? null));
  return { dimensionFields, metricFields, metricLabels };
}

function crossFilterSelection(entry: ActiveFilter | undefined, d0: DimensionRef | undefined): ScalarValue[] {
  const c = entry?.clause;
  if (c) return c.kind === "in" ? c.values : EMPTY;
  const own = entry?.clauses?.find((k) => k.kind === "in" && d0 && k.dimension.fieldId === d0.fieldId && k.dimension.granularity === d0.granularity);
  return own?.kind === "in" ? own.values : EMPTY;
}

type PlanInput = Parameters<typeof planWidget>[0];

// React Compiler can't memoize a value that a later call may mutate across a hook call, and an anchored plan is
// resolved after the anchor query hooks. Hook arguments and results are frozen, so planning in a hook keeps the plan
// and its inputs memoized.
function useWidgetPlan(
  widget: DataWidget,
  source: PlanInput["source"] | null,
  calendar: PlanInput["calendar"],
  interaction: PlanInput["interaction"],
  today: string,
  savedFilters: PlanInput["savedFilters"],
  namedPeriods: PlanInput["namedPeriods"],
) {
  "use memo";
  return source ? planWidget({ widget, source, calendar, interaction, today, savedFilters, namedPeriods }) : null;
}

/** Keeps the previous value while its JSON is unchanged, so requests and specs keep their identity. */
function useStableValue<T>(value: T): T {
  const key = JSON.stringify(value);
  const [stable, setStable] = useState({ key, value });
  if (stable.key === key) return stable.value;
  setStable({ key, value });
  return value;
}

function useQueryDebounce<T>(
  value: T,
  query: QuerySpec,
  optionalMetrics: DataWidget["optionalMetrics"],
  ds: DataSource | undefined,
): T {
  const [debounced, setDebounced] = useState(value);
  const prev = useRef({ query, optionalMetrics, ds });
  useEffect(() => {
    const configChanged = prev.current.query !== query || prev.current.optionalMetrics !== optionalMetrics || prev.current.ds !== ds;
    prev.current = { query, optionalMetrics, ds };
    if (Object.is(value, debounced)) return;
    const t = setTimeout(() => setDebounced(value), configChanged ? CONFIG_DEBOUNCE_MS : INTERACTION_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [value, debounced, query, optionalMetrics, ds]);
  return debounced;
}

type Props = { widget: DataWidget; ds: DataSource | undefined; theme: Theme };

export function WidgetContent({ widget, ds, theme }: Props) {
  const [sizeRef, size] = useElementSize<HTMLDivElement>();
  // A sparkline that is switched on but doesn't fit is hidden silently on the card; tell the Style tab instead.
  const sparklineTooSmall =
    widget.type === "scorecard" && widget.style.showSparkline === true && size.width > 0 && size.height > 0 && !canShowSparkline(size.width, size.height);
  const printing = use(PrintTheme) !== null;
  useEffect(() => {
    if (printing) return;
    useUiStore.getState().setSparklineTooSmall(widget.id, sparklineTooSmall);
    return () => useUiStore.getState().setSparklineTooSmall(widget.id, false);
  }, [widget.id, sparklineTooSmall, printing]);
  const current = useUiStore(
    useShallow((s) => ({
      filters: s.filters,
      drill: s.drill,
      sort: widget.type === "table" && s.mode === "view" ? s.tableSort[widget.id] : undefined,
      tablePage: widget.type === "table" ? (s.tablePage[widget.id] ?? 0) : 0,
      metricChoice: s.metricChoice[widget.id],
      parameters: ds?.parameters?.length ? s.parameters : NO_PARAMETERS,
    })),
  );
  const { filters, drill, tablePage } = current;
  const drillMode = useUiStore((s) => s.drillMode.has(widget.id));
  // What the chart asks about. It falls behind `current` while an answer is on its way, so dragging a slider draws each
  // answer instead of dropping them all until the drag ends.
  const [asking, setAsking] = useState(current);
  const dataState = useDataStatus((s) => (ds ? s.sources[ds.id]?.state : undefined));
  const unavailable = dataState === "needs-file" || dataState === "none";
  // While a source loads its table may not exist yet (a data snapshot still downloading), so querying it only fails.
  // Wait instead: the widget keeps its last result, or its skeleton, until the source is ready.
  const waiting = dataState === "loading" || dataState === undefined;

  const issue = specIssue(widget.type, widget.query, ds?.fields);
  const editing = useUiStore((s) => s.mode === "edit") && !printing;
  // Sent in either mode, so switching modes never changes a request; the server ignores them from anyone but an editor.
  const sendsDrafts = useUiStore(sendsDraftQueries);
  const latLongSetup = Boolean(issue) && editing && ds !== undefined && offersLatLongSetup(widget, ds.fields);

  const savedFilters = useSavedFilters(widget);
  const savedCalendar = useDocumentStore((s) => s.report.calendar);
  const namedPeriods = useDocumentStore((s) => s.report.namedPeriods);
  const calendar = resolveCalendar({ calendar: savedCalendar });
  const today = useToday(calendar.timeZone);
  const source = sqlSourceFor(ds, savedCalendar, asking.parameters);
  const asked = useSourceRequest(ds, asking.parameters);
  const live = asked !== null;
  const [lastGood, setLastGood] = useState<Snapshot | null>(null);
  const interaction = {
    filters: asking.filters,
    drill: asking.drill,
    tablePage: asking.tablePage,
    ...(asking.sort !== undefined && { tableSort: { [widget.id]: asking.sort } }),
    ...(asking.metricChoice !== undefined && { metricChoice: { [widget.id]: asking.metricChoice } }),
  };
  // Local planning validates dialect compatibility for live sources too (e.g. DialectError) without sending SQL over the wire.
  const planSource = source && !issue && !unavailable && !waiting ? source : null;
  const initial = useWidgetPlan(widget, planSource, calendar, interaction, today, savedFilters, namedPeriods);
  const anchorQuery = initial?.kind === "anchor" ? initial.anchorQuery : undefined;
  const anchorFieldId = initial?.kind === "anchor" ? initial.anchorFieldId : undefined;
  const duckAnchorQueries = !live && anchorQuery && dataState === "ready" ? { main: anchorQuery } : null;
  const { outcome: duckAnchor, retry: retryDuckAnchor } = useQueryBundle(duckAnchorQueries);
  const liveAnchorRequest: LiveRangeRequest | null =
    asked && anchorFieldId && dataState === "ready"
      ? asked({
          kind: "range" as const,
          widgetId: widget.id,
          dimension: { fieldId: anchorFieldId },
          calendar,
          // The server applies a viewer's saved widget's inline filters to its anchor bounds; an editor sends its draft's,
          // so View and Edit resolve the same anchors.
          ...(sendsDrafts && widget.query.filters.length > 0 && { filters: widget.query.filters }),
          ...(savedFilters.length > 0 && { savedFilters: savedFilters.map((p) => p.filter) }),
        })
      : null;
  const liveAnchor = useLiveQuery(liveAnchorRequest);
  const anchorReady = live ? liveAnchor.outcome?.status === "ready" : duckAnchor?.status === "ready";
  const anchorError = live
    ? (liveAnchor.outcome?.status === "error" ? liveAnchor.outcome.error : undefined)
    : (duckAnchor?.status === "error" ? duckAnchor.error : undefined);
  const retryAnchor = live ? liveAnchor.retry : retryDuckAnchor;
  const anchorRow = live
    ? (liveAnchor.outcome?.status === "ready" ? liveAnchor.outcome.response.result.rows[0] : undefined)
    : (duckAnchor?.status === "ready" ? duckAnchor.results.main.rows[0] : undefined);
  const built = initial?.kind === "anchor" && anchorReady ? initial.resolve(anchorRow) : initial;

  // While the anchor loads, a scorecard's value queries run already; its sparkline joins once the anchor resolves.
  const plannedQueries = useStableValue(built?.kind === "ready" || built?.kind === "anchor" ? built.queries : null);
  const duckQueries = !live ? plannedQueries : null;
  const debouncedDuck = useQueryDebounce(duckQueries, widget.query, widget.optionalMetrics, ds);
  // Wait for the anchored query to settle before running it. The debounce may still hold a query for the old range.
  const { outcome: duckOutcome, retry: retryDuck } = useQueryBundle(
    duckQueries === null || (anchorQuery && duckQueries !== debouncedDuck) ? null : debouncedDuck,
  );

  const baseLiveRequest: Omit<LiveWidgetQueryRequest, "anchors" | "onlyKeys" | "bypassCache"> | null =
    asked && dataState === "ready" && plannedQueries !== null
      ? asked({
          kind: "widget" as const,
          widgetId: widget.id,
          widget: projectWidgetForQuery(widget),
          calendar,
          interaction: scopeWidgetInteraction(widget, interaction),
          ...(savedFilters.length > 0 && { savedFilters: savedFilters.map((p) => p.filter) }),
          ...(namedPeriods && namedPeriods.length > 0 && { namedPeriods }),
          today,
        })
      : null;
  const baseLiveKey = baseLiveRequest ? liveWidgetBaseKey(baseLiveRequest) : null;

  // If the scorecard's value/comparison snapshot for this exact unanchored request is already settled and the anchor
  // just resolved the sparkline, request ONLY the sparkline queries so `main`/`comparison` are never re-run.
  const sparklineOnlyKeys =
    baseLiveKey !== null && initial?.kind === "anchor" && anchorReady && plannedQueries !== null
      ? selectSparklineOnlyKeys({
          baseKey: baseLiveKey,
          snapshotBaseKey: lastGood?.baseLiveKey ?? null,
          snapshotUsedSparklineOnlyKeys: lastGood?.usedSparklineOnlyKeys === true,
          onlyAddsSparkline: onlyAddsSparkline(lastGood?.queries, plannedQueries),
          plannedSparkline: plannedQueries.sparkline !== undefined,
          plannedSparklineComparison: plannedQueries.sparklineComparison !== undefined,
        })
      : undefined;

  const anchors: DateRangeAnchors | undefined =
    initial?.kind === "anchor" && anchorReady
      ? {
          today,
          calendar,
          ...(namedPeriods && namedPeriods.length > 0 && { namedPeriods }),
          earliestDate: toIsoDate(anchorRow?.[0]),
          latestDate: toIsoDate(anchorRow?.[1]),
        }
      : undefined;
  const rawLiveRequest: LiveWidgetQueryRequest | null = baseLiveRequest
    ? { ...baseLiveRequest, ...(anchors && { anchors }), ...(sparklineOnlyKeys && { onlyKeys: sparklineOnlyKeys }) }
    : null;
  const liveRequest = useStableValue(rawLiveRequest);
  const debouncedLive = useQueryDebounce(liveRequest, widget.query, widget.optionalMetrics, ds);
  const liveResult = useLiveQuery(
    liveRequest === null || (anchorFieldId && liveRequest !== debouncedLive) ? null : debouncedLive,
  );

  const mergedLiveResults =
    live && liveResult.outcome?.status === "ready"
      ? mergeLiveWidgetResults(
          lastGood?.baseLiveKey === baseLiveKey ? lastGood.results : null,
          liveResult.outcome.response.results,
          liveRequest?.onlyKeys,
        )
      : null;

  const outcome = live
    ? (liveResult.outcome?.status === "ready" && mergedLiveResults
        ? { status: "ready" as const, results: mergedLiveResults }
        : liveResult.outcome?.status === "error"
          ? { status: "error" as const, error: liveResult.outcome.error }
          : undefined)
    : duckOutcome;
  const retry = live ? liveResult.retry : retryDuck;

  const effSpec = useStableValue(built && "spec" in built ? built.spec : widget.query);
  const comparisonStatus = useStableValue(
    live && liveResult.outcome?.status === "ready" && liveResult.outcome.response.comparisonStatus
      ? liveResult.outcome.response.comparisonStatus
      : built?.kind === "ready" || built?.kind === "anchor"
        ? built.comparisonStatus
        : OFF,
  );
  const sparklineMeta = useStableValue(
    live && liveResult.outcome?.status === "ready" && liveResult.outcome.response.sparklineMeta
      ? liveResult.outcome.response.sparklineMeta
      : built?.kind === "ready"
        ? built.sparklineMeta
        : undefined,
  );
  const effWidget = effSpec === widget.query ? widget : { ...widget, query: effSpec };
  const described = describeQuery(effSpec, ds?.fields ?? EMPTY);

  // Stale-while-revalidate: remember the last good result and keep showing it, dimmed, while the next one loads.
  // Only a result for the *current* query/spec (debounce settled) is adopted, so result and spec always match.
  const active = live ? liveRequest !== null : duckQueries !== null;
  const settled = live ? debouncedLive === liveRequest : debouncedDuck === duckQueries;
  const readyResults = settled && outcome?.status === "ready" ? outcome.results : null;

  // A live source's answers can be slow and cost money, so it drops them for the newest question at once.
  const answering =
    live && !isLiveSource(ds) && anchorError === undefined && (active ? !(settled && outcome) : initial?.kind === "anchor" && !anchorReady);
  const behind = asking !== current;
  if (behind && !answering) setAsking(current);
  const catchUp = useEffectEvent(() => setAsking(current));
  useEffect(() => {
    if (!behind) return;
    const timer = setTimeout(catchUp, MAX_BEHIND_MS);
    return () => clearTimeout(timer);
  }, [behind]);

  const usedSparklineOnlyKeys = Boolean(liveRequest?.onlyKeys?.length);
  const currentSnapshot: Snapshot | null = readyResults
    ? {
        widget: effWidget,
        queries: plannedQueries,
        ...(live && baseLiveKey !== null && { baseLiveKey, usedSparklineOnlyKeys }),
        results: readyResults,
        comparisonStatus,
        sparklineMeta,
        ...described,
      }
    : null;
  if (currentSnapshot && lastGood !== currentSnapshot) {
    setLastGood(currentSnapshot);
  }
  const snapshot = active ? (currentSnapshot ?? lastGood) : null;
  // The value already shown stays current while only its sparkline loads, so it isn't dimmed.
  const refreshing = active && !(settled && outcome?.status === "ready") && !(plannedQueries !== null && onlyAddsSparkline(snapshot?.queries, plannedQueries));

  const Renderer = RENDERERS[widget.type];
  const selectedValues = crossFilterSelection(filters[crossFilterKey(widget.id)], effSpec.dimensions[0]);
  const action = clickAction(widget, drill[widget.id], drillMode);
  const widgetId = widget.id;
  const onElementClick = (value: ScalarValue, additive: boolean, second?: ScalarValue) => handleElementClick(widgetId, value, additive, second);
  const onHeaderSort = (column: string, additive: boolean) => handleTableSort(widgetId, column, additive);
  const onPageChange = (page: number) => useUiStore.getState().setTablePage(widgetId, page);

  // Not offered when the widget can neither filter nor drill, so the native menu stays available there.
  const [menu, setMenu] = useState<{ x: number; y: number; items: ElementMenuItem[] } | null>(null);
  const closeMenu = () => setMenu(null);
  const menuActions = elementMenuActions(widget, drill[widgetId]);
  const canMenu = menuActions.filter || menuActions.drill;
  const dimension = effSpec.dimensions[0];
  const dimensionField = dimension ? (ds?.fields.find((f) => f.id === dimension.fieldId) ?? null) : null;
  const breakdownDimension = effSpec.dimensions[1];
  const breakdownField = described.dimensionFields[1] ?? null;
  const onElementContextMenu = (value: ScalarValue, x: number, y: number, breakdown?: ScalarValue) => {
    const text = value === null ? "(blank)" : formatDimensionValue(value, dimensionField, dimension?.granularity, calendar.fiscalYearStartMonth);
    const current = useUiStore.getState().filters[crossFilterKey(widgetId)]?.clause;
    const sole = current?.kind === "in" && nextSelection(current.values, value, false).length === 0;
    const items: ElementMenuItem[] = [];
    if (menuActions.filter) {
      items.push({ id: "filter", label: sole ? `Clear filter on ${text}` : `Filter by ${text}`, icon: "filter", onSelect: () => filterByElement(widgetId, value) });
      if (breakdown !== undefined && breakdownDimension) {
        const breakdownText = breakdown === null ? "(blank)" : formatDimensionValue(breakdown, breakdownField, breakdownDimension.granularity, calendar.fiscalYearStartMonth);
        items.push(
          { id: "filter-segment", label: `Filter by ${text} · ${breakdownText}`, icon: "filter", onSelect: () => filterByBreakdown({ widgetId, breakdown, category: value }) },
          { id: "filter-breakdown", label: `Filter by ${breakdownText}`, icon: "filter", onSelect: () => filterByBreakdown({ widgetId, breakdown }) },
        );
      }
    }
    if (menuActions.drill) items.push({ id: "drill", label: `Drill into ${text}`, icon: "drill", onSelect: () => drillIntoElement(widgetId, value) });
    if (items.length) setMenu({ x, y, items });
  };
  // A menu belongs to the data it was opened on: drop it when the widget changes underneath it.
  const [menuDeps, setMenuDeps] = useState({ query: widget.query, current });
  if (
    menuDeps.query !== widget.query ||
    menuDeps.current !== current
  ) {
    setMenuDeps({ query: widget.query, current });
    if (menu !== null) setMenu(null);
  }

  let body: React.ReactNode;
  let busy = false;
  if (issue) {
    const createLatLong = latLongSetup && ds ? () => void createLatLongField(ds.id, widget.id) : undefined;
    body = <EmptyState type={widget.type} issue={issue} onCreateLatLong={createLatLong} />;
  }
  else if (unavailable) body = <UnavailableState />;
  else if (anchorError !== undefined) body = <ErrorState message={anchorError} onRetry={retryAnchor} />;
  else if (built?.kind === "error") body = <ErrorState message={built.message} />;
  else if (settled && outcome?.status === "error") {
    body = <ErrorState message={outcome.error} onRetry={retry} />;
  } else if (snapshot && Renderer) {
    const { main, ...extras } = snapshot.results;
    // Keep the previous spec's shape paired with the previous result; style edits apply immediately.
    const shown = snapshot.widget.style === widget.style ? snapshot.widget : { ...snapshot.widget, style: widget.style };
    // Built apart from its wrapper so the chart keeps its element (and skips re-rendering) while `refreshing` flips.
    const chart = (
      <Renderer
        widget={shown}
        result={main}
        {...extras}
        comparisonStatus={snapshot.comparisonStatus}
        sparklineMeta={snapshot.sparklineMeta}
        dimensionFields={snapshot.dimensionFields}
        metricFields={snapshot.metricFields}
        metricLabels={snapshot.metricLabels}
        theme={theme}
        calendar={calendar}
        selectedValues={selectedValues}
        onElementClick={action !== "none" ? onElementClick : undefined}
        onElementContextMenu={canMenu && snapshot.widget.query === effSpec ? onElementContextMenu : undefined}
        sort={effSpec.sort}
        onHeaderSort={widget.type === "table" ? onHeaderSort : undefined}
        page={tablePage}
        onPageChange={widget.type === "table" ? onPageChange : undefined}
        width={size.width}
        height={size.height}
      />
    );
    // A canvas has no text, so screen readers get the drawn chart's data as text.
    const drawn = isChartType(widget.type) && CHART_META[widget.type].echarts;
    body =
      size.width > 0 && size.height > 0 ? (
        <div className={`transition-opacity duration-150 ${refreshing ? "delay-200 opacity-50" : ""}`} style={{ width: size.width, height: size.height }}>
          {drawn && (
            <p className="sr-only">
              {chartSummary({ widget: shown, result: main, dimensionFields: snapshot.dimensionFields, metricFields: snapshot.metricFields, metricLabels: snapshot.metricLabels, calendar })}
            </p>
          )}
          {chart}
        </div>
      ) : null;
    // Unlike `refreshing`, a sparkline still on its way counts: print waits for the whole card.
    busy = (active && !(settled && outcome?.status === "ready")) || (initial?.kind === "anchor" && !anchorReady) || body === null;
  } else body = <Skeleton type={widget.type} />;

  return (
    <div
      ref={sizeRef}
      aria-busy={busy || undefined}
      className={`relative h-full w-full min-h-0 min-w-0 overflow-hidden ${action === "drill" ? "cursor-zoom-in [&_canvas]:cursor-zoom-in! [&_[data-row-index]]:cursor-zoom-in!" : ""}`}
      title={action === "drill" ? "Click a value to drill down" : undefined}
    >
      {body}
      {menu && <ElementContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={closeMenu} />}
    </div>
  );
}
