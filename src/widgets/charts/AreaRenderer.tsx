import type { ChartRendererProps } from "../types";
import { CartesianRenderer } from "./CartesianRenderer";

export function AreaRenderer(props: ChartRendererProps) {
  return <CartesianRenderer {...props} kind="area" />;
}
