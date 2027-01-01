export const HISTORY_CAP = 200;
export const COALESCE_WINDOW_MS = 800;

export type History<T> = {
  past: T[];
  present: T;
  future: T[];
  lastKey: string | undefined;
  lastAt: number;
};

export type PushOptions = {
  coalesceKey?: string;
  now?: number;
  cap?: number;
  windowMs?: number;
};

export function createHistory<T>(present: T): History<T> {
  return { past: [], present, future: [], lastKey: undefined, lastAt: 0 };
}

// An edit that rebuilt objects without changing a value (re-picking the current theme, saving an unchanged dialog) is
// no step, so it can't leave an undo that does nothing or drop redo. Immer shares unchanged subtrees, so this walks
// only the rebuilt ones.
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => Object.hasOwn(b, k) && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

export function pushState<T>(h: History<T>, next: T, opts: PushOptions = {}): History<T> {
  if (sameValue(h.present, next)) return h;
  const now = opts.now ?? Date.now();
  const cap = opts.cap ?? HISTORY_CAP;
  const windowMs = opts.windowMs ?? COALESCE_WINDOW_MS;
  const key = opts.coalesceKey;

  const merge = key !== undefined && key === h.lastKey && now - h.lastAt <= windowMs && h.past.length > 0;
  if (merge) {
    // A burst that ends where it started (type then delete, nudge there and back) leaves no step.
    const start = h.past[h.past.length - 1] as T;
    if (sameValue(start, next)) return { ...h, past: h.past.slice(0, -1), present: start, future: [], lastKey: undefined, lastAt: 0 };
    return { ...h, present: next, future: [], lastAt: now };
  }
  let past = [...h.past, h.present];
  if (past.length > cap) past = past.slice(past.length - cap);
  return { past, present: next, future: [], lastKey: key, lastAt: now };
}

export function undo<T>(h: History<T>): History<T> {
  if (h.past.length === 0) return h;
  const previous = h.past[h.past.length - 1] as T;
  return {
    past: h.past.slice(0, -1),
    present: previous,
    future: [h.present, ...h.future],
    lastKey: undefined, // the next edit must start a fresh step
    lastAt: 0,
  };
}

export function redo<T>(h: History<T>): History<T> {
  if (h.future.length === 0) return h;
  const [next, ...rest] = h.future as [T, ...T[]];
  return { past: [...h.past, h.present], present: next, future: rest, lastKey: undefined, lastAt: 0 };
}

export const canUndo = <T>(h: History<T>): boolean => h.past.length > 0;
export const canRedo = <T>(h: History<T>): boolean => h.future.length > 0;
