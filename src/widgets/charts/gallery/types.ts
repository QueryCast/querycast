import type { QueryResult } from "../../../query/result";
import type { DataWidget, Field } from "../../../document/types";

export type GalleryItem = {
  title: string;
  widget: DataWidget;
  result: QueryResult;
  dimensionFields: (Field | null)[];
  metricFields: (Field | null)[];
  width?: number;
  height?: number;
};
