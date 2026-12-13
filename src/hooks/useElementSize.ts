import { useState, type RefCallback } from "react";

export function useElementSize<T extends HTMLElement>(): [RefCallback<T>, { width: number; height: number }] {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const ref = (el: T | null) => {
    if (!el) return;
    let frame = 0;
    const apply = (w: number, h: number) => {
      const width = Math.round(w);
      const height = Math.round(h);
      setSize((s) => (s.width === width && s.height === height ? s : { width, height }));
    };
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]!.contentRect;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => apply(r.width, r.height));
    });
    ro.observe(el);
    apply(el.clientWidth, el.clientHeight);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  };
  return [ref, size];
}
