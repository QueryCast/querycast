import type { ChartRendererProps } from "../types";
import { CartesianRenderer } from "./CartesianRenderer";

export function LineRenderer(props: ChartRendererProps) {
  return <CartesianRenderer {...props} kind="line" />;
}
