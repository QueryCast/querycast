import { create } from "zustand";
import type { Breakpoint } from "../widgets/responsive";

export type Device = "desktop" | "tablet" | "mobile";

export const DEVICE_WIDTH: Record<Device, number | null> = { desktop: null, tablet: 768, mobile: 390 };

type ViewportState = {
  /** Written by PageView from the measured canvas width. Only "wide" allows layout edits. */
  breakpoint: Breakpoint;
  device: Device;
  setBreakpoint: (bp: Breakpoint) => void;
  setDevice: (device: Device) => void;
};

export const useViewportStore = create<ViewportState>()((set) => ({
  breakpoint: "wide",
  device: "desktop",
  setBreakpoint: (breakpoint) => set((s) => (s.breakpoint === breakpoint ? s : { breakpoint })),
  setDevice: (device) => set({ device }),
}));
