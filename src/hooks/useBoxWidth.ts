import { useLayoutEffect, useRef, useState } from "react";

// Use on elements without horizontal padding; measures in useLayoutEffect so the first paint has the real width.
export function useBoxWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = (w: number) => setWidth((prev) => (prev === Math.round(w) ? prev : Math.round(w)));
    apply(el.clientWidth);
    const ro = new ResizeObserver((entries) => apply(entries[0]!.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}
