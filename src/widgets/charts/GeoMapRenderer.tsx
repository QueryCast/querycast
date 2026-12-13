import { useEffect, useEffectEvent, useState } from "react";
import type { GeoData } from "../../geo/types";
import { loadGeoData, loadRegionShapes, loadWorldShapes, type MapShapes } from "../../geo/data";
import type { ChartRendererProps } from "../types";
import { EChart, registerMapShapes, type EChartClickEvent, type EChartContextMenuEvent } from "./EChart";
import { EmptyState } from "./EmptyState";
import { Skeleton } from "./Skeleton";
import { EMPTY_GEO_DATA, featureNames, mapName, needsGeoData, planMap, prepareShapes, resolveMapScope, shapeBounds, shapeExtent, WORLD } from "./geoMap";

const NOTE_HEIGHT = 22;
const NOOP = () => {};

type Loaded<T> = { key: string; value: T } | { key: string; error: string };

// Drops results for a key that is no longer current.
function useLoaded<T>(key: string | null, load: () => Promise<T>): Loaded<T> | null {
  const [state, setState] = useState<Loaded<T> | null>(null);
  const runLoad = useEffectEvent(load);
  useEffect(() => {
    if (key === null) return;
    let cancelled = false;
    runLoad().then(
      (value) => !cancelled && setState({ key, value }),
      (err: unknown) => !cancelled && setState({ key, error: err instanceof Error ? err.message : String(err) }),
    );
    return () => {
      cancelled = true;
    };
  }, [key]);
  return key !== null && state?.key === key ? state : null;
}

async function loadShapes(scope: string): Promise<MapShapes> {
  const shapes = prepareShapes(scope, scope === WORLD ? await loadWorldShapes() : await loadRegionShapes(scope));
  await registerMapShapes(mapName(scope), shapes);
  return shapes;
}

/** Plans the map, leaving room under it for the note when there is one and the card has space. */
function planMapFittingNote(props: ChartRendererProps, geoData: GeoData, shapes: Parameters<typeof planMap>[2]) {
  const draft = planMap(props, geoData, shapes);
  return draft.note && props.height > NOTE_HEIGHT * 3 ? planMap({ ...props, height: props.height - NOTE_HEIGHT }, geoData, shapes) : draft;
}

// Map data is fetched from this origin, and only when a map needs it.
export function GeoMapRenderer(props: ChartRendererProps) {
  const { widget, result, dimensionFields, metricFields, metricLabels, theme, selectedValues, width, height, onElementClick, onElementContextMenu } = props;
  const wantsData = needsGeoData(props);
  const geo = useLoaded<GeoData>(wantsData ? "geo" : null, loadGeoData);
  const geoData = wantsData ? (geo && "value" in geo ? geo.value : null) : EMPTY_GEO_DATA;
  const scope = geoData ? resolveMapScope({ widget, result, dimensionFields }, geoData).scope : null;
  const shapes = useLoaded<MapShapes>(scope, () => loadShapes(scope!));
  const ready = shapes && "value" in shapes ? shapes.value : null;
  const bounds = ready ? shapeBounds(ready) : null;
  const extent = ready ? shapeExtent(ready) : null;
  const names = ready ? featureNames(ready) : undefined;

  const clickable = Boolean(onElementClick);
  const menu = Boolean(onElementContextMenu);
  const mapProps: ChartRendererProps = {
    widget,
    result,
    dimensionFields,
    metricFields,
    metricLabels,
    theme,
    selectedValues,
    width,
    height,
    onElementClick: clickable ? NOOP : undefined,
    onElementContextMenu: menu ? NOOP : undefined,
  };
  const model = geoData ? planMapFittingNote(mapProps, geoData, { bounds, extent, names }) : null;

  const handleClick = (ev: EChartClickEvent) => {
    const hit = model?.hitTest?.(ev);
    if (hit && onElementClick) onElementClick(hit.category, ev.additive);
  };
  const handleContextMenu = (ev: EChartContextMenuEvent): boolean => {
    const hit = model?.hitTest?.({ dataIndex: ev.dataIndex, seriesIndex: ev.seriesIndex ?? 0, data: ev.data });
    if (!hit || !onElementContextMenu) return false;
    onElementContextMenu(hit.category, ev.clientX, ev.clientY);
    return true;
  };

  // A setup hint beats a load failure: fixing the setup is the next step, and the hint's map may not need that data.
  if (model?.hint) return <Message width={width} height={height} theme={theme} text={model.hint} />;
  const failed = (geo && "error" in geo) || (shapes && "error" in shapes);
  if (failed) return <Message width={width} height={height} theme={theme} text="The map data could not be loaded." role="alert" />;
  if (model?.empty) return <EmptyState width={width} height={height} theme={theme} />;
  if (!model || !ready) {
    return (
      <div style={{ width, height }}>
        <Skeleton type={widget.type} />
      </div>
    );
  }

  const showNote = Boolean(model.note) && height > NOTE_HEIGHT * 3;
  const chartHeight = showNote ? height - NOTE_HEIGHT : height;
  return (
    <div style={{ width, height, display: "flex", flexDirection: "column" }}>
      <EChart
        option={model.option}
        width={width}
        height={chartHeight}
        type={widget.type}
        onClick={clickable ? handleClick : undefined}
        onContextMenu={menu ? handleContextMenu : undefined}
      />
      {showNote && (
        <div
          role="note"
          title={model.unplaced.join(", ")}
          style={{
            height: NOTE_HEIGHT,
            lineHeight: `${NOTE_HEIGHT}px`,
            padding: "0 8px",
            fontSize: 11,
            color: theme.mutedText,
            fontFamily: theme.fontFamily,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {model.note}
        </div>
      )}
    </div>
  );
}

type BoxProps = Pick<ChartRendererProps, "width" | "height" | "theme">;

function Message({ width, height, theme, text, role }: BoxProps & { text: string; role?: "alert" }) {
  return (
    <div
      role={role ?? "note"}
      style={{
        width,
        height,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        textAlign: "center",
        padding: 16,
        boxSizing: "border-box",
        fontSize: 13,
        color: theme.mutedText,
        fontFamily: theme.fontFamily,
      }}
    >
      {text}
    </div>
  );
}
