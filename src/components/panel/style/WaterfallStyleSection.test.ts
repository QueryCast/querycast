import { describe, expect, it } from "vitest";
import type { WidgetStyle } from "../../../document/types";
import { setWaterfallTotal } from "./WaterfallStyleSection";

describe("setWaterfallTotal", () => {
  it("saves false when the total is turned off and removes the key when it is turned on", () => {
    const style: WidgetStyle = {};
    setWaterfallTotal(style, false);
    expect(style).toEqual({ waterfallTotal: false });
    setWaterfallTotal(style, true);
    expect(style).toEqual({});
    expect("waterfallTotal" in style).toBe(false);
  });
});
