import type { ChartRendererProps } from "../types";
import { CartesianRenderer } from "./CartesianRenderer";

export function ComboRenderer(props: ChartRendererProps) {
  return <CartesianRenderer {...props} kind="combo" />;
}
