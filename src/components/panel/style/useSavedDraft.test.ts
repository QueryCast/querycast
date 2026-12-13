import { describe, expect, it } from "vitest";
import { keepDraft, type SavedDraft } from "./useSavedDraft";

describe("keepDraft", () => {
  it("keeps a draft while the saved value is the one its edit left", () => {
    const draft: SavedDraft<string> = { scope: "w1", saved: "5", value: "5." };
    expect(keepDraft(draft, "w1", "5")).toBe(draft);
  });

  it("drops it when another widget is selected", () => {
    expect(keepDraft({ scope: "w1", saved: "5", value: "5." }, "w2", "5")).toBeNull();
  });

  it("drops it on undo, and redo doesn't bring the stale text back", () => {
    const typed: SavedDraft<string> = { scope: "w1", saved: "5", value: "5." };
    const afterUndo = keepDraft(typed, "w1", "");
    expect(afterUndo).toBeNull();
    expect(keepDraft(afterUndo, "w1", "5")).toBeNull();
  });
});
