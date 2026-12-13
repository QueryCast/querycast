export type PanelPrefs = { inspectorCollapsed: boolean };

export const PANEL_PREFS_KEY = "querycast.panels";
export const NARROW_WINDOW_BELOW = 1200;

const DEFAULTS: PanelPrefs = { inspectorCollapsed: false };

export function parsePanelPrefs(raw: string | null | undefined): PanelPrefs {
  if (!raw) return DEFAULTS;
  try {
    const v = JSON.parse(raw) as Partial<PanelPrefs> | null;
    return { inspectorCollapsed: v?.inspectorCollapsed === true };
  } catch {
    return DEFAULTS;
  }
}

export function loadPanelPrefs(): PanelPrefs {
  try {
    return parsePanelPrefs(globalThis.localStorage?.getItem(PANEL_PREFS_KEY));
  } catch {
    return DEFAULTS;
  }
}

export function savePanelPrefs(prefs: PanelPrefs): void {
  try {
    globalThis.localStorage?.setItem(PANEL_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* storage unavailable (private mode, quota): the panels just forget their state */
  }
}
