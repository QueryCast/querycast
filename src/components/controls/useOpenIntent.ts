import { useEffect, useState, type PointerEvent } from "react";
import { isLiveSource, type DataSource } from "../../document/types";

/** How long the pointer rests on a control before its options or bounds start loading, so passing over it costs nothing. */
export const HOVER_INTENT_MS = 60;

export type OpenIntentController = {
  onPointerEnter: (e: Pick<PointerEvent, "pointerType">) => void;
  onPointerLeave: () => void;
  onPointerDown: () => void;
  onFocus: () => void;
  onBlur: () => void;
  dispose: () => void;
};

// Hover, focus and press are tracked independently so moving the pointer off a keyboard-focused control does not
// clear focus intent.
export function createOpenIntent(onChange: (intent: boolean) => void, delayMs = HOVER_INTENT_MS): OpenIntentController {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let hovered = false;
  let focused = false;
  let pressed = false;
  let active = false;

  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const emit = () => {
    const next = hovered || focused || pressed;
    if (next !== active) {
      active = next;
      onChange(next);
    }
  };
  const onPointerEnter = (e: Pick<PointerEvent, "pointerType">) => {
    // Touch has no hover; a tap goes straight to pointerdown.
    if (e.pointerType !== "mouse" && e.pointerType !== "pen") return;
    cancel();
    timer = setTimeout(() => {
      timer = null;
      hovered = true;
      emit();
    }, delayMs);
  };
  const onPointerLeave = () => {
    cancel();
    hovered = false;
    pressed = false;
    emit();
  };
  const onPointerDown = () => {
    cancel();
    pressed = true;
    emit();
  };
  const onFocus = () => {
    cancel();
    focused = true;
    emit();
  };
  const onBlur = () => {
    focused = false;
    pressed = false;
    emit();
  };
  return { onPointerEnter, onPointerLeave, onPointerDown, onFocus, onBlur, dispose: cancel };
}

export function useOpenIntent() {
  const [intent, setIntent] = useState(false);
  const [controller] = useState(() => createOpenIntent(setIntent));
  useEffect(() => controller.dispose, [controller]);
  const handlers = {
    onPointerEnter: controller.onPointerEnter,
    onPointerLeave: controller.onPointerLeave,
    onPointerDown: controller.onPointerDown,
    onFocus: controller.onFocus,
    onBlur: controller.onBlur,
  };
  return { intent, handlers };
}

// `activated` stays latched until `resetKey` changes, so moving off or blurring a live control does not abort an
// in-flight options or bounds query before it populates the cache.
export function useLatchedOpenIntent(resetKey: string) {
  const { intent, handlers } = useOpenIntent();
  const [activatedKey, setActivatedKey] = useState<string | null>(null);
  const [prev, setPrev] = useState({ intent: false, resetKey });
  if (prev.intent !== intent || prev.resetKey !== resetKey) {
    setPrev({ intent, resetKey });
    if (intent) setActivatedKey(resetKey);
  }
  const reset = () => setActivatedKey(null);
  const activated = intent || activatedKey === resetKey;
  return { intent, activated, reset, handlers };
}

export type DeferredControlKind = "dropdown" | "multiselect" | "daterange" | "slider" | "fixedlist";

export function shouldLoadControl(
  kind: DeferredControlKind,
  ds: Pick<DataSource, "kind"> | undefined,
  state: { open?: boolean; intent?: boolean; activated?: boolean } = {},
): boolean {
  if (kind === "fixedlist") return true;
  if (!isLiveSource(ds)) {
    if (kind === "daterange" || kind === "slider") return true;
    return Boolean(state.open);
  }
  if (kind === "slider") return Boolean(state.activated || state.intent);
  return Boolean(state.open || state.intent || state.activated);
}
