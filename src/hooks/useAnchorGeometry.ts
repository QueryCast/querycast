import { useSyncExternalStore } from "react";

export type AnchorGeometry = { rect: DOMRect; viewportWidth: number; viewportHeight: number };

function subscribe(onChange: () => void) {
  window.addEventListener("resize", onChange);
  window.addEventListener("scroll", onChange, true);
  return () => {
    window.removeEventListener("resize", onChange);
    window.removeEventListener("scroll", onChange, true);
  };
}

const noSubscription = () => () => {};

// useSyncExternalStore needs the same object back while nothing moved.
const lastMeasured = new WeakMap<Element, AnchorGeometry>();

function measure(anchor: Element): AnchorGeometry {
  const rect = anchor.getBoundingClientRect();
  const prev = lastMeasured.get(anchor);
  if (
    prev &&
    prev.viewportWidth === window.innerWidth &&
    prev.viewportHeight === window.innerHeight &&
    prev.rect.top === rect.top &&
    prev.rect.left === rect.left &&
    prev.rect.width === rect.width &&
    prev.rect.height === rect.height
  ) {
    return prev;
  }
  const next = { rect, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight };
  lastMeasured.set(anchor, next);
  return next;
}

/** Where `anchor` sits in the viewport, kept current through scrolling and resizing. Null while there is no anchor. */
export function useAnchorGeometry(anchor: Element | null): AnchorGeometry | null {
  return useSyncExternalStore(anchor ? subscribe : noSubscription, () => (anchor ? measure(anchor) : null));
}
