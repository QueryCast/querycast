import { DECORATION_COLOR_TOKENS, isCustomColor, paletteRef, resolveColor, type ColorToken } from "../../document/colors";
import type { ColorRef, Theme } from "../../document/types";

const TOKEN_LABEL: Record<ColorToken, string> = {
  surface: "Surface",
  background: "Background",
  border: "Border",
  text: "Text",
  mutedText: "Muted text",
  accent: "Accent",
  transparent: "Transparent",
  positive: "Positive",
  negative: "Negative",
  warning: "Warning",
};

const CHECKER = "repeating-conic-gradient(#d4d4d8 0% 25%, #fff 0% 50%) 50% / 8px 8px";

/** A hex string `<input type="color">` accepts (#rrggbb); anything else (e.g. #abc) is expanded. */
function toInputHex(css: string): string {
  if (/^#[0-9a-f]{6}$/i.test(css)) return css.toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(css);
  return short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase() : "#000000";
}

// `onChange(ref, coalesce)`: `coalesce` is true while a native colour dialog is being dragged.
export function ColorField({ label, value, theme, tokens = DECORATION_COLOR_TOKENS, onChange }: {
  label: string;
  value: ColorRef;
  theme: Theme;
  tokens?: readonly ColorToken[];
  onChange: (ref: ColorRef, coalesce?: boolean) => void;
}) {
  const swatch = (ref: ColorRef, name: string) => (
    <button
      key={ref}
      type="button"
      title={name}
      aria-label={`${label}: ${name}`}
      aria-pressed={value === ref}
      onClick={() => onChange(ref)}
      className={`size-5 rounded border transition-shadow ${value === ref ? "ring-2 ring-indigo-500 ring-offset-1" : "hover:ring-1 hover:ring-zinc-400"} border-zinc-300`}
      style={{ background: ref === "transparent" ? CHECKER : resolveColor(ref, theme) }}
    />
  );
  const custom = isCustomColor(value);
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1.5">
      {tokens.map((t) => swatch(t, TOKEN_LABEL[t]))}
      <span className="mx-0.5 h-4 w-px bg-zinc-200" aria-hidden />
      {theme.palette.map((_, i) => swatch(paletteRef(i), `Palette ${i + 1}`))}
      <label
        title="Custom colour"
        className={`relative size-5 cursor-pointer overflow-hidden rounded border border-zinc-300 ${custom ? "ring-2 ring-indigo-500 ring-offset-1" : "hover:ring-1 hover:ring-zinc-400"}`}
        style={{ background: custom ? value : "conic-gradient(#f87171, #facc15, #4ade80, #38bdf8, #a78bfa, #f87171)" }}
      >
        <input
          type="color"
          aria-label={`${label}: custom colour`}
          value={toInputHex(resolveColor(value, theme))}
          onChange={(e) => onChange(e.target.value, true)}
          className="absolute inset-0 size-full cursor-pointer opacity-0"
        />
      </label>
    </div>
  );
}
