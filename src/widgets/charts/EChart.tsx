import { use, useEffect, useEffectEvent, useRef, useState } from "react";
import type { ComposeOption, ECElementEvent, ECharts, ElementEvent } from "echarts/core";
import type {
  BarSeriesOption,
  BoxplotSeriesOption,
  FunnelSeriesOption,
  GaugeSeriesOption,
  HeatmapSeriesOption,
  LineSeriesOption,
  MapSeriesOption,
  PieSeriesOption,
  ScatterSeriesOption,
  TreemapSeriesOption,
} from "echarts/charts";
import type {
  GeoComponentOption,
  GridComponentOption,
  LegendComponentOption,
  MarkAreaComponentOption,
  MarkLineComponentOption,
  TitleComponentOption,
  TooltipComponentOption,
  VisualMapComponentOption,
} from "echarts/components";
import type { WidgetType } from "../../document/types";
import { PrintTheme } from "../../ui/print";
import { Skeleton } from "./Skeleton";
import { fitPeriodLabels } from "./periodAnnotations";
import {
  createEventDeduper,
  extractClientPoint,
  extractNativeEvent,
  isAdditiveModifier,
  isPointInPlotGrid,
  preventNativeDefault,
  resolvePlotCategoryIndex,
  type PlotClickAxis,
} from "./interaction";

export type ChartOption = ComposeOption<
  | BarSeriesOption
  | BoxplotSeriesOption
  | LineSeriesOption
  | PieSeriesOption
  | FunnelSeriesOption
  | TreemapSeriesOption
  | GaugeSeriesOption
  | HeatmapSeriesOption
  | MapSeriesOption
  | ScatterSeriesOption
  | GridComponentOption
  | TooltipComponentOption
  | LegendComponentOption
  | TitleComponentOption
  | VisualMapComponentOption
  | GeoComponentOption
  | MarkAreaComponentOption
  | MarkLineComponentOption
>;

export type EChartClickEvent = {
  dataIndex: number;
  seriesIndex: number;
  name: string;
  additive: boolean;
  data?: unknown;
};

export type EChartContextMenuEvent = {
  dataIndex: number;
  /** The plot-area fallback resolves only a category. */
  seriesIndex?: number;
  name: string;
  clientX: number;
  clientY: number;
  data?: unknown;
};

type EChartsModule = typeof import("echarts/core");

let echartsPromise: Promise<EChartsModule> | null = null;

function loadECharts(): Promise<EChartsModule> {
  echartsPromise ??= Promise.all([
    import("echarts/core"),
    import("echarts/charts"),
    import("echarts/components"),
    import("echarts/renderers"),
  ])
    .then(([core, charts, components, renderers]) => {
      core.use([
        charts.BarChart,
        charts.BoxplotChart,
        charts.LineChart,
        charts.PieChart,
        charts.FunnelChart,
        charts.TreemapChart,
        charts.GaugeChart,
        charts.HeatmapChart,
        charts.MapChart,
        charts.ScatterChart,
        components.GridComponent,
        components.TooltipComponent,
        components.LegendComponent,
        components.TitleComponent,
        components.VisualMapComponent,
        components.GeoComponent,
        components.MarkAreaComponent,
        components.MarkLineComponent,
        renderers.CanvasRenderer,
        renderers.SVGRenderer,
      ]);
      return core;
    })
    .catch((err) => {
      echartsPromise = null;
      throw err;
    });
  return echartsPromise;
}

const registeredMaps = new Set<string>();

// Await it before rendering an option that names the map. The shapes come from the bundled map data, never a third party.
export async function registerMapShapes(name: string, geoJson: unknown): Promise<void> {
  const echarts = await loadECharts();
  if (registeredMaps.has(name)) return;
  echarts.registerMap(name, geoJson as Parameters<typeof echarts.registerMap>[1]);
  registeredMaps.add(name);
}

export function preloadECharts(): Promise<void> {
  return loadECharts().then(
    () => undefined,
    () => undefined,
  );
}

type EChartProps = {
  option: ChartOption;
  width: number;
  height: number;
  /** Picks the skeleton shown until the chart first draws. */
  type: WidgetType;
  notMerge?: boolean;
  onClick?: (event: EChartClickEvent) => void;
  /** Return `true` when handled so the native event is prevented; `false` keeps the browser's own context menu. */
  onContextMenu?: (event: EChartContextMenuEvent) => boolean;
  /** A click anywhere in the cartesian plot area maps to the nearest category on this axis, firing once. */
  plotClickAxis?: PlotClickAxis;
  plotContextMenuAxis?: PlotClickAxis;
  plotCategoryCount?: number;
};

const TAP_REDRAW_MS = 1000;

const isTouchEvent = (event: unknown) =>
  (typeof TouchEvent !== "undefined" && event instanceof TouchEvent) || (event as { pointerType?: string } | undefined)?.pointerType === "touch";

type DrawnOption = { series?: { data?: unknown[] }[]; xAxis?: DrawnAxis[]; yAxis?: DrawnAxis[] };
type DrawnAxis = { type?: string; data?: unknown[] };

// The data item's own name (pie, map), its coordinates (heatmap, scatter), else its category on a category axis.
function elementName(chart: ECharts, seriesIndex: number, dataIndex: number): string | null {
  const option = chart.getOption() as DrawnOption;
  const item = option.series?.[seriesIndex]?.data?.[dataIndex];
  if (item && typeof item === "object" && "name" in item) return String(item.name);
  const value = item && typeof item === "object" && "value" in item ? item.value : item;
  if (Array.isArray(value)) return JSON.stringify(value);
  const axis = [...(option.xAxis ?? []), ...(option.yAxis ?? [])].find((a) => a.type === "category");
  const category = axis?.data?.[dataIndex];
  const label = category && typeof category === "object" && "value" in category ? category.value : category;
  return label === null || label === undefined ? null : String(label);
}

// `option` must keep its identity across re-renders, or each one calls `setOption` again.
export function EChart({
  option,
  width,
  height,
  type,
  notMerge = true,
  onClick,
  onContextMenu,
  plotClickAxis,
  plotContextMenuAxis,
  plotCategoryCount = 0,
}: EChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const instanceRef = useRef<ECharts | null>(null);
  const tapRef = useRef<{ seriesIndex: number; dataIndex: number; name: string; at: number } | null>(null);
  const [ready, setReady] = useState(false);
  // Printed charts draw as vectors, so they stay sharp at any paper size or zoom.
  const renderer: "svg" | "canvas" = use(PrintTheme) ? "svg" : "canvas";

  // A tap that filters redraws the chart, which drops the tooltip the tap opened, and touch has no hover to bring it back.
  // The name check skips a redraw that put a different element at that index, as a drill does.
  const rememberTap = (chart: ECharts, seriesIndex: number, dataIndex: number) => {
    const name = elementName(chart, seriesIndex, dataIndex);
    if (name !== null) tapRef.current = { seriesIndex, dataIndex, name, at: performance.now() };
  };

  const labelsFittedRef = useRef(false);
  const sizeRef = useRef({ width, height });
  const resizePending = useEffectEvent(() => sizeRef.current.width !== width || sizeRef.current.height !== height);
  const currentOption = useEffectEvent(() => option);
  const getInitConfig = useEffectEvent(() => ({ option, notMerge, width, height, renderer }));

  const onChartClick = useEffectEvent((params: ECElementEvent, deduper: ReturnType<typeof createEventDeduper>) => {
    if (!onClick || typeof params.dataIndex !== "number") return;
    const nativeEvent = extractNativeEvent(params.event);
    if (deduper.isHandled(nativeEvent)) return;
    deduper.markHandled(nativeEvent);
    const seriesIndex = typeof params.seriesIndex === "number" ? params.seriesIndex : 0;
    if (isTouchEvent(nativeEvent) && instanceRef.current) rememberTap(instanceRef.current, seriesIndex, params.dataIndex);
    onClick({
      dataIndex: params.dataIndex,
      seriesIndex,
      name: typeof params.name === "string" ? params.name : "",
      additive: isAdditiveModifier(params.event),
      data: params.data,
    });
  });

  const onChartContextMenu = useEffectEvent(
    (params: ECElementEvent, chart: ECharts, deduper: ReturnType<typeof createEventDeduper>) => {
      if (!onContextMenu || params.componentType !== "series" || typeof params.dataIndex !== "number") return;
      const nativeEvent = extractNativeEvent(params.event);
      if (deduper.isHandled(nativeEvent)) return;
      const clientPoint = extractClientPoint(params.event);
      if (!clientPoint) return;
      const handled = onContextMenu({
        dataIndex: params.dataIndex,
        seriesIndex: typeof params.seriesIndex === "number" ? params.seriesIndex : undefined,
        name: typeof params.name === "string" ? params.name : "",
        clientX: clientPoint.clientX,
        clientY: clientPoint.clientY,
        data: params.data,
      });
      if (handled) {
        // The app shows its own menu; don't leave the hover tooltip floating beside it.
        chart.dispatchAction({ type: "hideTip" });
        deduper.markHandled(nativeEvent);
        preventNativeDefault(params.event);
      }
    },
  );

  const onZrClick = useEffectEvent(
    (zrEvent: ElementEvent, chart: ECharts, deduper: ReturnType<typeof createEventDeduper>) => {
      if (!onClick || !plotClickAxis || plotCategoryCount <= 0) return;

      const nativeEvent = extractNativeEvent(zrEvent);
      if (typeof nativeEvent?.button === "number" && nativeEvent.button !== 0) return;
      if (deduper.isHandled(nativeEvent)) return;

      const point: [number, number] = [zrEvent.offsetX, zrEvent.offsetY];
      const dataIndex = resolvePlotCategoryIndex(chart, point, plotClickAxis, plotCategoryCount);
      if (dataIndex === null) return;

      deduper.markHandled(nativeEvent);
      if (isTouchEvent(nativeEvent)) rememberTap(chart, 0, dataIndex);
      onClick({
        dataIndex,
        seriesIndex: 0,
        name: "",
        additive: isAdditiveModifier(zrEvent),
      });
    },
  );

  const onZrContextMenu = useEffectEvent(
    (zrEvent: ElementEvent, chart: ECharts, deduper: ReturnType<typeof createEventDeduper>) => {
      if (!onContextMenu || !plotContextMenuAxis || plotCategoryCount <= 0) return;

      const nativeEvent = extractNativeEvent(zrEvent);
      if (deduper.isHandled(nativeEvent)) return;
      const clientPoint = extractClientPoint(zrEvent);
      if (!clientPoint) return;

      const point: [number, number] = [zrEvent.offsetX, zrEvent.offsetY];
      const dataIndex = resolvePlotCategoryIndex(chart, point, plotContextMenuAxis, plotCategoryCount);
      if (dataIndex === null) return;

      const handled = onContextMenu({
        dataIndex,
        name: "",
        clientX: clientPoint.clientX,
        clientY: clientPoint.clientY,
      });
      if (handled) {
        // The app shows its own menu; don't leave the hover tooltip floating beside it.
        chart.dispatchAction({ type: "hideTip" });
        deduper.markHandled(nativeEvent);
        preventNativeDefault(zrEvent);
      }
    },
  );

  const onZrMouseMove = useEffectEvent((zrEvent: ElementEvent, chart: ECharts) => {
    if (!onClick || !plotClickAxis || plotCategoryCount <= 0) return;
    const point: [number, number] = [zrEvent.offsetX, zrEvent.offsetY];
    if (isPointInPlotGrid(chart, point)) {
      chart.getZr().setCursorStyle("pointer");
    }
  });

  useEffect(() => {
    let cancelled = false;
    let chart: ECharts | null = null;

    loadECharts().then((echarts) => {
      if (cancelled || !containerRef.current) return;
      const init = getInitConfig();
      const instance = echarts.init(containerRef.current, undefined, {
        renderer: init.renderer,
        width: init.width > 0 ? init.width : undefined,
        height: init.height > 0 ? init.height : undefined,
      });
      chart = instance;
      instanceRef.current = instance;
      sizeRef.current = { width: init.width, height: init.height };
      // Dev builds (Playwright e2e) can read the drawn option: `el.__echarts.getOption()` on a `[data-echarts]` element.
      if (import.meta.env.DEV) Object.assign(containerRef.current, { __echarts: instance });

      // Deduplicate direct element events (chart.on(...)) and plot-area events (zr.on(...))
      // that originate from the same user interaction.
      const clickDeduper = createEventDeduper();
      const contextMenuDeduper = createEventDeduper();

      instance.on("click", (params: ECElementEvent) => onChartClick(params, clickDeduper));
      instance.on("contextmenu", (params: ECElementEvent) => onChartContextMenu(params, instance, contextMenuDeduper));
      instance.on("finished", () => {
        if (containerRef.current) containerRef.current.dataset.echarts = "ready";
      });

      const zr = instance.getZr();
      zr.on("click", (zrEvent: ElementEvent) => onZrClick(zrEvent, instance, clickDeduper));
      zr.on("contextmenu", (zrEvent: ElementEvent) => onZrContextMenu(zrEvent, instance, contextMenuDeduper));
      zr.on("mousemove", (zrEvent: ElementEvent) => onZrMouseMove(zrEvent, instance));

      containerRef.current.dataset.echarts = "rendering";
      instance.setOption(init.option, { notMerge: init.notMerge });
      labelsFittedRef.current = fitPeriodLabels(instance, init.option);
      setReady(true);
    });

    const container = containerRef.current;
    return () => {
      cancelled = true;
      if (chart) {
        chart.dispose();
      }
      instanceRef.current = null;
      if (container) delete container.dataset.echarts;
      if (import.meta.env.DEV && container) delete (container as { __echarts?: unknown }).__echarts;
    };
  }, []);

  const hasPlotClick = Boolean(onClick && plotClickAxis && plotCategoryCount > 0);
  useEffect(() => {
    if (!hasPlotClick) {
      instanceRef.current?.getZr().setCursorStyle("default");
    }
  }, [hasPlotClick]);

  useEffect(() => {
    const chart = instanceRef.current;
    if (!chart) return;
    if (containerRef.current) containerRef.current.dataset.echarts = "rendering";
    chart.setOption(option, { notMerge });
    // When the size changed too, the resize effect below fits the labels once, after resizing.
    labelsFittedRef.current = !resizePending() && fitPeriodLabels(chart, option);
    const tap = tapRef.current;
    if (tap && performance.now() - tap.at < TAP_REDRAW_MS && elementName(chart, tap.seriesIndex, tap.dataIndex) === tap.name) {
      chart.dispatchAction({ type: "showTip", seriesIndex: tap.seriesIndex, dataIndex: tap.dataIndex });
    }
  }, [option, notMerge]);

  useEffect(() => {
    const chart = instanceRef.current;
    if (!chart || width <= 0 || height <= 0) return;
    if (labelsFittedRef.current) chart.setOption(currentOption());
    chart.resize({ width, height });
    sizeRef.current = { width, height };
    labelsFittedRef.current = fitPeriodLabels(chart, currentOption());
  }, [width, height]);

  const safeW = Math.max(0, Math.floor(width));
  const safeH = Math.max(0, Math.floor(height));

  return (
    <div
      style={{
        position: "relative",
        width: safeW,
        height: safeH,
        overflow: "hidden",
      }}
    >
      <div ref={containerRef} aria-hidden="true" style={{ width: safeW, height: safeH }} />
      {!ready && (
        <div className="absolute inset-0">
          <Skeleton type={type} />
        </div>
      )}
    </div>
  );
}
