import { createContext } from "react";
import { create } from "zustand";
import type { Theme } from "../document/types";

/** True while the print view is mounted, from the print action until the print dialog closes. */
export const usePrintStore = create<{ printing: boolean }>(() => ({ printing: false }));

/** The theme the print view draws with; null everywhere else. Widgets inside it render as a viewer sees them. */
export const PrintTheme = createContext<Theme | null>(null);
