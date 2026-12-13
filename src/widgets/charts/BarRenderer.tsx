import type { ChartRendererProps } from "../types";
import { CartesianRenderer } from "./CartesianRenderer";

export function BarRenderer(props: ChartRendererProps) {
  return <CartesianRenderer {...props} kind="bar" />;
}
