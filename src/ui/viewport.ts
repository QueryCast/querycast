import { create } from "zustand";
import type { Breakpoint } from "../widgets/responsive";

export type Device = "desktop" | "tablet" | "mobile";

export const DEVICE_WIDTH: Record<Device, number | null> = { desktop: null, tablet: 768, mobile: 390 };

type ViewportState = {
  /** Written by PageView from the measured canvas width. Only "wide" allows layout edits. */
  breakpoint: Breakpoint;
  device: Device;
  /** Pixels each rendered text box needs to show all its text, by widget id. */
  textHeights: Record<string, number>;
  setBreakpoint: (bp: Breakpoint) => void;
  setDevice: (device: Device) => void;
  setTextHeight: (widgetId: string, height: number) => void;
};

export const useViewportStore = create<ViewportState>()((set) => ({
  breakpoint: "wide",
  device: "desktop",
  textHeights: {},
  setBreakpoint: (breakpoint) => set((s) => (s.breakpoint === breakpoint ? s : { breakpoint })),
  setDevice: (device) => set({ device }),
  setTextHeight: (widgetId, height) => set((s) => (s.textHeights[widgetId] === height ? s : { textHeights: { ...s.textHeights, [widgetId]: height } })),
}));
