import { describe, expect, it } from "vitest";
import type { DataSource } from "../../document/types";
import { sourcePrompt } from "./boundSourceHooks";

const sheet = (overrides: Partial<NonNullable<DataSource["sheet"]>> = {}): DataSource => ({
  id: "ds1",
  name: "Sales",
  kind: "sheets",
  fileName: "Sales",
  fields: [],
  sheet: { id: "file-1", published: false, private: true, gid: "7", ...overrides },
});
const unbound = { bound: false, shareViewOnly: false, status: undefined, serverKeepsSheets: true };

describe("what an unbound private sheet asks for (review round 1, bug 6)", () => {
  it("a copied or disconnected source asks to Reconnect", () => {
    expect(sourcePrompt(sheet(), unbound)).toEqual({ kind: "reconnect" });
  });

  it("a source saved before tabs asks to pick its tab, not to reconnect", () => {
    expect(sourcePrompt(sheet({ gid: undefined }), unbound)).toEqual({ kind: "pick-tab" });
  });

  it("a failed bind says why, with a retry", () => {
    expect(sourcePrompt(sheet(), { ...unbound, status: { state: "ready", bindError: "Google refused the refresh. Try again." } })).toEqual({
      kind: "bind-failed",
      error: "Google refused the refresh. Try again.",
    });
  });

  it("asks nothing of a bound source, while binding, in a share view, without server refresh, or on the viewer's credentials", () => {
    expect(sourcePrompt(sheet(), { ...unbound, bound: true })).toBeNull();
    expect(sourcePrompt(sheet(), { ...unbound, status: { state: "ready", snapshotting: true } })).toBeNull();
    expect(sourcePrompt(sheet(), { ...unbound, shareViewOnly: true })).toBeNull();
    expect(sourcePrompt(sheet(), { ...unbound, serverKeepsSheets: false })).toBeNull();
    expect(sourcePrompt(sheet({ dataCredentials: "viewer" }), unbound)).toBeNull();
    expect(sourcePrompt({ ...sheet(), sheet: { id: "f", published: true } }, unbound)).toBeNull();
  });
});
