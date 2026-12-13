import { beforeEach, describe, expect, it } from "vitest";
import { parsePanelPrefs, PANEL_PREFS_KEY } from "./panelPrefs";
import { useUiStore } from "./store";

class MemoryStorage {
  data = new Map<string, string>();
  getItem(k: string) { return this.data.get(k) ?? null; }
  setItem(k: string, v: string) { this.data.set(k, v); }
}

const ui = () => useUiStore.getState();
let storage: MemoryStorage;
beforeEach(() => {
  storage = new MemoryStorage();
  (globalThis as { localStorage?: unknown }).localStorage = storage;
  useUiStore.setState({ mode: "edit", selectedWidgetId: null, inspectorCollapsed: false, inspectorOpen: true, dataPanelOpen: false, inspectorOverlay: false, windowNarrow: false });
});

describe("panel prefs", () => {
  it("parses defensively, ignoring the old data sidebar choice", () => {
    expect(parsePanelPrefs(null)).toEqual({ inspectorCollapsed: false });
    expect(parsePanelPrefs("not json")).toEqual({ inspectorCollapsed: false });
    expect(parsePanelPrefs('{"sidebarCollapsed":true,"inspectorCollapsed":"yes"}')).toEqual({ inspectorCollapsed: false });
    expect(parsePanelPrefs('{"inspectorCollapsed":true}')).toEqual({ inspectorCollapsed: true });
  });
});

describe("editor panels", () => {
  it("the Data menu toggles without saving anything, and only in edit mode", () => {
    ui().toggleDataPanel();
    expect(ui().dataPanelOpen).toBe(true);
    ui().toggleDataPanel();
    expect(ui().dataPanelOpen).toBe(false);
    expect(storage.data.size).toBe(0);
    ui().setMode("view");
    ui().toggleDataPanel();
    expect(ui().dataPanelOpen).toBe(false);
  });

  it("switching to view mode closes the Data menu", () => {
    ui().toggleDataPanel();
    ui().setMode("view");
    expect(ui().dataPanelOpen).toBe(false);
  });

  it("on a narrow window the Data menu and the property panel overlay never cover each other", () => {
    ui().setWindowNarrow(true);
    ui().toggleDataPanel();
    ui().toggleInspector();
    expect(ui().inspectorOverlay).toBe(true);
    expect(ui().dataPanelOpen).toBe(false);
    ui().toggleDataPanel();
    expect(ui().dataPanelOpen).toBe(true);
    expect(ui().inspectorOverlay).toBe(false);
  });

  it("selecting a widget opens a collapsed property panel without changing the saved choice", () => {
    ui().toggleInspector();
    expect(ui().inspectorOpen).toBe(false);
    expect(JSON.parse(storage.data.get(PANEL_PREFS_KEY)!).inspectorCollapsed).toBe(true);
    ui().selectWidget("w1");
    expect(ui().inspectorOpen).toBe(true);
    expect(JSON.parse(storage.data.get(PANEL_PREFS_KEY)!).inspectorCollapsed).toBe(true);
    ui().toggleInspector();
    ui().selectWidget(null);
    expect(ui().inspectorOpen).toBe(false);
  });

  it("switching mode asks the canvas to scroll back to the top", () => {
    const before = ui().canvasScrollEpoch;
    ui().setMode("view");
    expect(ui().canvasScrollEpoch).toBe(before + 1);
    ui().setMode("view");
    expect(ui().canvasScrollEpoch).toBe(before + 1);
    ui().setMode("edit");
    expect(ui().canvasScrollEpoch).toBe(before + 2);
  });
});
