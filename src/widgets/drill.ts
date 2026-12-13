// These mutate immer drafts.
import type { DimensionRef, DataWidget } from "../document/types";
import { unlabelled } from "../query/liveProtocol";

/** Moves level `from` to `to`, never touching level 0 (that is the widget's own dimension). */
export function moveHierarchyLevel(h: DimensionRef[], from: number, to: number): void {
  if (from < 1 || to < 1 || from >= h.length || to >= h.length || from === to) return;
  const [item] = h.splice(from, 1);
  h.splice(to, 0, item!);
}

/**
 * Keeps hierarchy[0] equal to dimensions[0] after any edit (changing the dimension, reordering table columns...),
 * and drops the drill config when the widget has no dimension left. Call at the end of a widget update recipe.
 */
export function syncDrill(w: DataWidget): void {
  if (!w.drill) return;
  const d0 = w.query.dimensions[0];
  if (!d0) {
    delete w.drill;
    return;
  }
  const h = w.drill.hierarchy;
  if (h.length === 0) h.push(unlabelled(d0));
  else if (h[0]!.fieldId !== d0.fieldId || h[0]!.granularity !== d0.granularity) h[0] = unlabelled(d0);
}
