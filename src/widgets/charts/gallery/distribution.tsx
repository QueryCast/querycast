import type { ChartType, DataWidget, Field, WidgetStyle } from "../../../document/types";
import type { GalleryItem } from "./types";

const field = (id: string, name: string, type: Field["type"], role: Field["role"], numberFormat?: Field["numberFormat"]): Field => ({
  id,
  sourceName: id,
  name,
  type,
  role,
  ...(numberFormat && { numberFormat }),
});

const orderValue = field("order_value", "Order value", "number", "metric", "currency");
const latency = field("latency", "Latency (ms)", "number", "metric");
const region = field("region", "Region", "text", "dimension");
const channel = field("channel", "Channel", "text", "dimension");

function widget(type: ChartType, dimensions: Field[], style: WidgetStyle = {}): DataWidget {
  return {
    id: `gallery-${type}-${dimensions.map((d) => d.id).join("-")}-${JSON.stringify(style).length}`,
    type,
    dataSourceId: "gallery",
    layout: { x: 0, y: 0, w: 24, h: 14 },
    query: { dimensions: dimensions.map((d) => ({ fieldId: d.id })), metrics: [], filters: [], sort: [] },
    style: { showTitle: true, ...style },
  };
}

const histCols = ["bin", "bin_start", "bin_end", "m0", "bin_step", "bin_origin", "bin_count", "null_count"];
const histBdCols = ["bin", "bin_start", "bin_end", "d1", "m0", "bin_step", "bin_origin", "bin_count", "null_count"];
const boxCols = ["__kind", "d0", "low", "q1", "median", "q3", "high", "min", "max", "n", "outlier", "__pos"];

export const items: GalleryItem[] = [
  {
    title: "Histogram · auto nice bins",
    widget: widget("histogram", [orderValue], { showLabels: true }),
    result: {
      columns: histCols,
      rows: [
        [0, 0, 50, 18, 50, 0, 8, 3],
        [1, 50, 100, 54, 50, 0, 8, 3],
        [2, 100, 150, 92, 50, 0, 8, 3],
        [3, 150, 200, 118, 50, 0, 8, 3],
        [4, 200, 250, 76, 50, 0, 8, 3],
        [5, 250, 300, 41, 50, 0, 8, 3],
        [7, 350, 400, 12, 50, 0, 8, 3],
      ],
    },
    dimensionFields: [orderValue],
    metricFields: [],
  },
  {
    title: "Histogram · stacked breakdown",
    widget: widget("histogram", [orderValue, channel], { showLegend: true }),
    result: {
      columns: histBdCols,
      rows: [
        [0, 0, 100, "Direct", 32, 100, 0, 5, 0],
        [0, 0, 100, "Partner", 14, 100, 0, 5, 0],
        [1, 100, 200, "Direct", 74, 100, 0, 5, 0],
        [1, 100, 200, "Partner", 48, 100, 0, 5, 0],
        [2, 200, 300, "Direct", 42, 100, 0, 5, 0],
        [2, 200, 300, "Partner", 63, 100, 0, 5, 0],
        [3, 300, 400, "Direct", 18, 100, 0, 5, 0],
        [3, 300, 400, "Partner", 29, 100, 0, 5, 0],
        [4, 400, 500, "Partner", 11, 100, 0, 5, 0],
      ],
    },
    dimensionFields: [orderValue, channel],
    metricFields: [],
  },
  {
    title: "Histogram · overlaid breakdown",
    widget: widget("histogram", [orderValue, channel], { showLegend: true, histogramDisplay: "overlaid" }),
    result: {
      columns: histBdCols,
      rows: [
        [0, 0, 100, "Direct", 32, 100, 0, 5, 0],
        [0, 0, 100, "Partner", 14, 100, 0, 5, 0],
        [1, 100, 200, "Direct", 74, 100, 0, 5, 0],
        [1, 100, 200, "Partner", 48, 100, 0, 5, 0],
        [2, 200, 300, "Direct", 42, 100, 0, 5, 0],
        [2, 200, 300, "Partner", 63, 100, 0, 5, 0],
        [3, 300, 400, "Direct", 18, 100, 0, 5, 0],
        [3, 300, 400, "Partner", 29, 100, 0, 5, 0],
        [4, 400, 500, "Partner", 11, 100, 0, 5, 0],
      ],
    },
    dimensionFields: [orderValue, channel],
    metricFields: [],
  },
  {
    title: "Box plot · quartiles and outliers",
    widget: widget("boxplot", [region, orderValue]),
    result: {
      columns: boxCols,
      rows: [
        ["box", "North America", 45, 110, 175, 240, 390, 45, 580, 320, null, 1],
        ["outlier", "North America", null, null, null, null, null, null, null, null, 465, 1],
        ["outlier", "North America", null, null, null, null, null, null, null, null, 580, 1],
        ["box", "EMEA", 30, 95, 150, 215, 340, 30, 490, 245, null, 2],
        ["outlier", "EMEA", null, null, null, null, null, null, null, null, 490, 2],
        ["box", "APAC", 25, 70, 120, 180, 310, 25, 310, 190, null, 3],
        ["box", "LATAM", 20, 55, 92, 140, 235, 20, 360, 110, null, 4],
        ["outlier", "LATAM", null, null, null, null, null, null, null, null, 360, 4],
      ],
    },
    dimensionFields: [region, orderValue],
    metricFields: [],
  },
  {
    title: "Box plot · horizontal, no outliers",
    widget: widget("boxplot", [region, latency], { horizontal: true, boxplotOutliers: false }),
    result: {
      columns: boxCols,
      rows: [
        ["box", "us-east", 12, 24, 34, 48, 82, 12, 82, 410, null, 1],
        ["box", "eu-west", 18, 32, 44, 62, 104, 18, 104, 290, null, 2],
        ["box", "ap-south", 28, 48, 66, 91, 145, 28, 145, 180, null, 3],
      ],
    },
    dimensionFields: [region, latency],
    metricFields: [],
  },
];
