import type { CSSProperties, ReactNode } from "react";
import type { WidgetType } from "../../document/types";

const shade = (percent: number) => `color-mix(in srgb, var(--qc-text) ${percent}%, transparent)`;
const FILL = shade(8);
const STRONG = shade(13);
const RULE = shade(6);

const LINE_POINTS = "0,62 14,48 28,55 42,30 57,40 71,22 85,34 100,18";
const BAR_HEIGHTS = [45, 58, 70, 62, 55, 48, 85, 72, 60, 80, 75, 50, 40, 68, 65, 52];
const BAR_WIDTH = { width: "56%", maxWidth: 72 };

function Gridlines() {
  return [0, 1, 2, 3].map((i) => (
    <div
      key={i}
      style={i === 3
        ? { position: "absolute", left: 0, right: 0, bottom: 0, borderTop: `1px solid ${STRONG}` }
        : { position: "absolute", left: 0, right: 0, top: `${(i / 3) * 100}%`, borderTop: `1px dashed ${RULE}` }}
    />
  ));
}

function Plot({ children }: { children: ReactNode }) {
  return (
    <div className="relative h-full">
      <Gridlines />
      {children}
    </div>
  );
}

function Line({ points, area }: { points: string; area?: boolean }) {
  return (
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible">
      {area && <polygon points={`0,100 ${points} 100,100`} fill={FILL} />}
      <polyline points={points} fill="none" stroke={STRONG} strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Bars({ heights, thinOut }: { heights: number[]; thinOut?: boolean }) {
  return (
    <div className="@container absolute inset-0 flex">
      {heights.map((h, i) => (
        <div key={i} className={`h-full flex-1 items-end justify-center ${thinOut && i % 2 ? "hidden @xl:flex" : "flex"}`}>
          <div style={{ ...BAR_WIDTH, height: `${h}%`, borderRadius: "3px 3px 0 0", background: FILL }} />
        </div>
      ))}
    </div>
  );
}

const TABLE_WIDTHS = [70, 55, 80, 62, 48, 74];

function Table({ rowHeaders }: { rowHeaders?: boolean }) {
  const cols = rowHeaders ? [28, 18, 18, 18, 18] : [34, 22, 22, 22];
  const row = (index: number | null) => (
    <div
      key={index ?? "header"}
      className="flex w-full shrink-0 items-center gap-2.5"
      style={{ height: index === null ? 22 : 20, borderBottom: `1px solid ${index === null ? STRONG : RULE}` }}
    >
      {cols.map((w, c) => {
        const width = index === null ? 55 : (TABLE_WIDTHS[(index + c) % TABLE_WIDTHS.length] ?? 55);
        const strong = index === null || (rowHeaders && c === 0);
        return (
          <div key={c} className={`flex ${c > 0 ? "justify-end" : ""}`} style={{ flex: `0 0 calc(${w}% - 8px)` }}>
            <div style={{ height: 7, width: `${width}%`, maxWidth: width * 2, borderRadius: 3, background: strong ? STRONG : FILL }} />
          </div>
        );
      })}
    </div>
  );
  // Column wrap pushes rows that don't fit into a hidden second column, so no row is cut in half.
  return (
    <div className="flex h-full flex-col flex-wrap overflow-hidden">
      {row(null)}
      {Array.from({ length: 30 }, (_, i) => row(i))}
    </div>
  );
}

const HEATMAP_LEVELS = [0.3, 0.8, 0.5, 1, 0.2, 0.6, 0.9, 0.4, 0.7];

const SCATTER_POINTS = [
  [8, 70], [15, 58], [22, 64], [28, 45], [35, 52], [41, 38], [48, 44], [53, 30], [60, 36],
  [66, 22], [72, 28], [79, 18], [85, 24], [91, 12], [30, 72], [57, 60], [75, 48],
] as const;

const WATERFALL_STEPS = [[0, 40], [40, 62], [50, 62], [50, 80], [30, 80], [0, 30]] as const;

const FUNNEL_WIDTHS = [100, 80, 62, 46, 32];
const HISTOGRAM_HEIGHTS = [12, 24, 42, 66, 86, 92, 78, 54, 34, 18, 10];
const BOXPLOT_SHAPES = [
  { low: 15, q1: 30, med: 48, q3: 64, high: 80 },
  { low: 25, q1: 42, med: 58, q3: 74, high: 90 },
  { low: 10, q1: 22, med: 36, q3: 52, high: 70 },
  { low: 20, q1: 38, med: 52, q3: 68, high: 84 },
] as const;

const block = (background: string, extra?: CSSProperties): CSSProperties => ({ borderRadius: 3, background, ...extra });

function shape(type: WidgetType): ReactNode {
  switch (type) {
    case "scorecard":
      return (
        <div className="flex h-full flex-col items-start justify-center gap-2 px-1">
          <div className="h-9 w-2/5" style={block(FILL, { maxWidth: 200 })} />
          <div className="h-2.5 w-1/4" style={block(FILL, { maxWidth: 120 })} />
        </div>
      );
    case "table":
      return <Table />;
    case "pivot":
      return <Table rowHeaders />;
    case "line":
      return <Plot><Line points={LINE_POINTS} /></Plot>;
    case "area":
      return <Plot><Line points={LINE_POINTS} area /></Plot>;
    case "combo":
      return (
        <Plot>
          <Bars heights={[40, 55, 48, 70, 52, 62, 38, 58]} />
          <Line points="6,40 19,30 31,36 44,18 56,28 69,14 81,24 94,10" />
        </Plot>
      );
    case "waterfall":
      return (
        <Plot>
          {WATERFALL_STEPS.map(([low, high], i) => (
            <div
              key={i}
              style={block(i === 0 || i === WATERFALL_STEPS.length - 1 ? STRONG : FILL, {
                position: "absolute",
                left: `${((i + 0.5) * 100) / WATERFALL_STEPS.length}%`,
                translate: "-50%",
                width: `calc(${BAR_WIDTH.width} / ${WATERFALL_STEPS.length})`,
                maxWidth: BAR_WIDTH.maxWidth,
                bottom: `${low}%`,
                height: `${high - low}%`,
              })}
            />
          ))}
        </Plot>
      );
    case "heatmap":
      return (
        <div className="grid h-full gap-[3px]" style={{ gridTemplateColumns: "repeat(10, 1fr)", gridTemplateRows: "repeat(5, 1fr)" }}>
          {Array.from({ length: 50 }, (_, i) => (
            <div key={i} style={block(shade(4 + (HEATMAP_LEVELS[(i * 7 + 3) % HEATMAP_LEVELS.length] ?? 0) * 10))} />
          ))}
        </div>
      );
    case "scatter":
      return (
        <Plot>
          <div className="absolute inset-y-0 left-0" style={{ borderLeft: `1px solid ${STRONG}` }} />
          {SCATTER_POINTS.map(([x, y], i) => (
            <div key={i} className="absolute size-2 rounded-full" style={{ left: `${x}%`, top: `${y}%`, background: STRONG }} />
          ))}
        </Plot>
      );
    case "pie":
      return (
        <div className="flex h-full items-center justify-center">
          <div className="aspect-square h-3/4 rounded-full" style={{ background: FILL }} />
        </div>
      );
    case "gauge":
      return (
        <div className="flex h-full items-center justify-center">
          <svg viewBox="0 0 100 58" className="h-[85%] max-w-full">
            <path d="M10 52 A40 40 0 0 1 90 52" fill="none" stroke={FILL} strokeWidth={12} strokeLinecap="round" />
            <path d="M10 52 A40 40 0 0 1 72 21" fill="none" stroke={STRONG} strokeWidth={12} strokeLinecap="round" />
            <rect x={38} y={40} width={24} height={8} rx={2} fill={STRONG} />
          </svg>
        </div>
      );
    case "treemap":
      return (
        <div className="grid h-full gap-[3px]" style={{ gridTemplateColumns: "3fr 2fr 1.4fr", gridTemplateRows: "1fr 1fr" }}>
          <div className="row-span-2" style={block(shade(12))} />
          <div style={block(shade(10))} />
          <div className="grid gap-[3px]" style={{ gridTemplateRows: "1.5fr 1fr" }}>
            <div style={block(FILL)} />
            <div style={block(shade(6))} />
          </div>
          <div className="col-span-2 grid gap-[3px]" style={{ gridTemplateColumns: "1.3fr 1fr 1fr" }}>
            <div style={block(FILL)} />
            <div style={block(shade(7))} />
            <div style={block(shade(5))} />
          </div>
        </div>
      );
    case "funnel":
      return (
        <div className="flex h-full flex-col items-center justify-center gap-1">
          {FUNNEL_WIDTHS.map((w) => (
            <div key={w} className="max-h-10 flex-1" style={block(FILL, { width: `${w}%` })} />
          ))}
        </div>
      );
    case "histogram":
      return (
        <Plot>
          <div className="absolute inset-0 flex items-end gap-[2px] px-1">
            {HISTOGRAM_HEIGHTS.map((h, i) => (
              <div key={i} className="flex-1" style={block(FILL, { height: `${h}%`, borderRadius: "2px 2px 0 0" })} />
            ))}
          </div>
        </Plot>
      );
    case "boxplot":
      return (
        <Plot>
          <div className="absolute inset-0 flex items-stretch justify-around px-3">
            {BOXPLOT_SHAPES.map((b, i) => (
              <div key={i} className="relative h-full w-8">
                <div style={{ position: "absolute", left: "50%", bottom: `${b.low}%`, height: `${b.high - b.low}%`, width: 2, translate: "-50%", background: STRONG }} />
                <div style={block(FILL, { position: "absolute", left: "15%", right: "15%", bottom: `${b.q1}%`, height: `${b.q3 - b.q1}%`, border: `1.5px solid ${STRONG}` })} />
                <div style={{ position: "absolute", left: "15%", right: "15%", bottom: `${b.med}%`, height: 2, background: STRONG }} />
              </div>
            ))}
          </div>
        </Plot>
      );
    case "filledMap":
    case "bubbleMap":
      return <div className="h-full" style={block(FILL, { borderRadius: 8 })} />;
    default:
      return <Plot><Bars heights={BAR_HEIGHTS} thinOut /></Plot>;
  }
}

/** The loading shape for a widget: shown while its query runs and until its chart has drawn, so it never changes in between. */
export function Skeleton({ type }: { type: WidgetType }) {
  return (
    <div aria-hidden="true" data-skeleton className="pointer-events-none h-full w-full animate-pulse motion-reduce:animate-none">
      {shape(type)}
    </div>
  );
}
