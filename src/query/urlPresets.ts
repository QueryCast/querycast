/**
 * Unknown keys and invalid values are ignored without error; controls without a URL name are never preset or encoded.
 * Presets are a convenience, never access control.
 */
import { isDataWidget } from "../document/selectors";
import type {
  CalendarSettings,
  DataWidget,
  DimensionRef,
  Field,
  FilterClause,
  FilterState,
  Report,
  ScalarValue,
} from "../document/types";
import { DATE_PRESETS, isIsoDate, matchPreset, presetRange, resolveCalendar, todayIso, toIsoDate, type DatePresetId } from "./calendar";
import { compareScalars, sameScalar } from "./effectiveSpec";
import { filtersFromDefaults, isControlType } from "./interaction";
import { isValidUrlName } from "./urlNames";

export type ParsedControlPreset =
  | { ok: true; clause: FilterClause | null }
  | { ok: false };

export type PresetContext = {
  today?: string;
  calendar?: Partial<CalendarSettings>;
};

const DATE_PRESET_IDS: ReadonlySet<string> = new Set(DATE_PRESETS.map((p) => p.id));
const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseStrictNumber(raw: string): number | null {
  if (!STRICT_NUMBER_RE.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return n === 0 ? 0 : n;
}

function encodeListItem(value: ScalarValue): string {
  if (value === null) return "\\0";
  return String(value).replace(/\\/g, "\\\\").replace(/,/g, "\\,");
}

type ListToken = { isNull: true } | { isNull: false; text: string };

/** `\,` and `\\` escape, `\0` is SQL NULL. */
function splitListTokens(raw: string): ListToken[] | null {
  const segments: string[] = [];
  let cur = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      cur += ch + raw[i + 1]!;
      i++;
    } else if (ch === ",") {
      if (cur.length === 0) return null;
      segments.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.length === 0) return null;
  segments.push(cur);

  return segments.map((seg): ListToken => {
    if (seg === "\\0") return { isNull: true };
    let text = "";
    for (let i = 0; i < seg.length; i++) {
      const ch = seg[i]!;
      if (ch === "\\" && i + 1 < seg.length && (seg[i + 1] === "," || seg[i + 1] === "\\")) {
        text += seg[i + 1]!;
        i++;
      } else {
        text += ch;
      }
    }
    return { isNull: false, text };
  });
}

function parseListPreset(dimension: DimensionRef, field: Field, raw: string): ParsedControlPreset {
  if (field.type === "date") return { ok: false };
  if (raw === "") return { ok: true, clause: null };
  const tokens = splitListTokens(raw);
  if (!tokens) return { ok: false };

  const values: ScalarValue[] = [];
  for (const token of tokens) {
    let parsed: ScalarValue;
    if (token.isNull) {
      parsed = null;
    } else if (field.type === "number") {
      const num = parseStrictNumber(token.text);
      if (num === null) return { ok: false };
      parsed = num;
    } else if (field.type === "boolean") {
      if (token.text === "true") parsed = true;
      else if (token.text === "false") parsed = false;
      else return { ok: false };
    } else {
      parsed = token.text;
    }
    if (!values.some((v) => sameScalar(v, parsed))) values.push(parsed);
  }
  return { ok: true, clause: { kind: "in", dimension, values } };
}

function parseDateRangePreset(dimension: DimensionRef, field: Field, raw: string, ctx?: PresetContext): ParsedControlPreset {
  if (field.type !== "date") return { ok: false };
  if (raw === "") return { ok: false };

  if (DATE_PRESET_IDS.has(raw)) {
    const preset = raw as DatePresetId;
    if (preset === "all") return { ok: true, clause: null };
    const today = ctx?.today ?? todayIso(new Date(), ctx?.calendar?.timeZone);
    const range = presetRange(preset, today, ctx?.calendar);
    return { ok: true, clause: { kind: "range", dimension, ...range } };
  }

  if (isIsoDate(raw)) {
    return { ok: true, clause: { kind: "range", dimension, from: raw, to: raw } };
  }

  const sep = raw.includes("..") ? ".." : raw.includes("/") ? "/" : raw.includes(",") ? "," : null;
  if (!sep) return { ok: false };
  const parts = raw.split(sep);
  if (parts.length !== 2) return { ok: false };
  const [fromRaw, toRaw] = parts as [string, string];
  if (fromRaw === "" && toRaw === "") return { ok: false };
  if (fromRaw !== "" && !isIsoDate(fromRaw)) return { ok: false };
  if (toRaw !== "" && !isIsoDate(toRaw)) return { ok: false };
  if (fromRaw !== "" && toRaw !== "" && fromRaw > toRaw) return { ok: false };

  return {
    ok: true,
    clause: {
      kind: "range",
      dimension,
      ...(fromRaw ? { from: fromRaw } : {}),
      ...(toRaw ? { to: toRaw } : {}),
    },
  };
}

function parseSliderPreset(dimension: DimensionRef, field: Field, raw: string): ParsedControlPreset {
  if (field.type !== "number") return { ok: false };
  if (raw === "") return { ok: false };
  if (raw === "all") return { ok: true, clause: null };

  if (raw.includes("..")) {
    const parts = raw.split("..");
    if (parts.length !== 2) return { ok: false };
    const [fromRaw, toRaw] = parts as [string, string];
    if (fromRaw === "" && toRaw === "") return { ok: false };
    const from = fromRaw === "" ? undefined : parseStrictNumber(fromRaw);
    const to = toRaw === "" ? undefined : parseStrictNumber(toRaw);
    if (fromRaw !== "" && from === null) return { ok: false };
    if (toRaw !== "" && to === null) return { ok: false };
    if (typeof from === "number" && typeof to === "number" && from > to) return { ok: false };
    return {
      ok: true,
      clause: {
        kind: "range",
        dimension,
        ...(typeof from === "number" ? { from } : {}),
        ...(typeof to === "number" ? { to } : {}),
      },
    };
  }

  const single = parseStrictNumber(raw);
  if (single === null) return { ok: false };
  return { ok: true, clause: { kind: "range", dimension, from: single } };
}

function parseInputPreset(dimension: DimensionRef, field: Field, raw: string): ParsedControlPreset {
  if (field.type !== "text") return { ok: false };
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, clause: null };
  return { ok: true, clause: { kind: "contains", dimension, text: trimmed } };
}

function parseCheckboxPreset(dimension: DimensionRef, field: Field, raw: string): ParsedControlPreset {
  if (field.type !== "boolean") return { ok: false };
  if (raw === "true") return { ok: true, clause: { kind: "in", dimension, values: [true] } };
  if (raw === "false") return { ok: true, clause: null };
  return { ok: false };
}

export function parseControlPreset(
  widget: Pick<DataWidget, "type" | "query">,
  field: Field | null,
  raw: string,
  ctx?: PresetContext,
): ParsedControlPreset {
  const dim = widget.query.dimensions[0];
  if (!dim || !field || !isControlType(widget.type) || widget.type === "parameter") return { ok: false };

  switch (widget.type) {
    case "dropdown":
    case "multiselect":
    case "fixedlist":
      return parseListPreset(dim, field, raw);
    case "daterange":
      return parseDateRangePreset({ fieldId: dim.fieldId }, field, raw, ctx);
    case "slider":
      return parseSliderPreset({ fieldId: dim.fieldId }, field, raw);
    case "input":
      return parseInputPreset({ fieldId: dim.fieldId }, field, raw);
    case "checkbox":
      return parseCheckboxPreset({ fieldId: dim.fieldId }, field, raw);
    default:
      return { ok: false };
  }
}

export function encodeControlPreset(
  widget: Pick<DataWidget, "type">,
  field: Field | null,
  clause: FilterClause | null,
  ctx?: PresetContext,
): string | null {
  if (!field || !isControlType(widget.type) || widget.type === "parameter") return null;

  switch (widget.type) {
    case "dropdown":
    case "multiselect":
    case "fixedlist": {
      if (field.type === "date") return null;
      if (!clause || clause.kind !== "in" || clause.values.length === 0) return "";
      return clause.values.map(encodeListItem).join(",");
    }
    case "daterange": {
      if (field.type !== "date") return null;
      if (!clause || clause.kind !== "range") return "all";
      const from = toIsoDate(clause.from) ?? undefined;
      const to = toIsoDate(clause.to) ?? undefined;
      if (!from && !to) return "all";
      const today = ctx?.today ?? todayIso(new Date(), ctx?.calendar?.timeZone);
      const preset = matchPreset({ from, to }, today, ctx?.calendar);
      if (preset && preset !== "all") return preset;
      if (from && to) return `${from}..${to}`;
      return from ? `${from}..` : `..${to!}`;
    }
    case "slider": {
      if (field.type !== "number") return null;
      if (!clause || clause.kind !== "range") return "all";
      const from = typeof clause.from === "number" && Number.isFinite(clause.from) ? clause.from : undefined;
      const to = typeof clause.to === "number" && Number.isFinite(clause.to) ? clause.to : undefined;
      if (from !== undefined && to !== undefined) return `${from}..${to}`;
      if (from !== undefined) return String(from);
      if (to !== undefined) return `..${to}`;
      return "all";
    }
    case "input": {
      if (field.type !== "text") return null;
      if (!clause || clause.kind !== "contains") return "";
      return clause.text.trim();
    }
    case "checkbox": {
      if (field.type !== "boolean") return null;
      return clause?.kind === "in" && clause.values.includes(true) ? "true" : "false";
    }
    default:
      return null;
  }
}

function fieldOfControl(report: Report, widget: DataWidget): Field | null {
  const fieldId = widget.query.dimensions[0]?.fieldId;
  if (!fieldId) return null;
  return report.dataSources.find((d) => d.id === widget.dataSourceId)?.fields.find((f) => f.id === fieldId) ?? null;
}

function canonicalInValues(values: readonly ScalarValue[]): ScalarValue[] {
  const unique: ScalarValue[] = [];
  for (const v of values) {
    if (!unique.some((o) => sameScalar(o, v))) unique.push(v);
  }
  return unique.sort(compareScalars);
}

function clausesEqual(widget: Pick<DataWidget, "type">, a: FilterClause | null, b: FilterClause | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === "in" && b.kind === "in") {
    const va = canonicalInValues(a.values);
    const vb = canonicalInValues(b.values);
    return va.length === vb.length && va.every((v, i) => sameScalar(v, vb[i]!));
  }
  if (a.kind === "contains" && b.kind === "contains") {
    return a.text.trim() === b.text.trim();
  }
  if (a.kind === "range" && b.kind === "range") {
    if (widget.type === "daterange") {
      return (toIsoDate(a.from) ?? undefined) === (toIsoDate(b.from) ?? undefined) &&
        (toIsoDate(a.to) ?? undefined) === (toIsoDate(b.to) ?? undefined);
    }
    return a.from === b.from && a.to === b.to;
  }
  return false;
}

/** In page order: the first control to claim a URL name keeps it. */
function namedControls(report: Report): Map<string, DataWidget> {
  const byName = new Map<string, DataWidget>();
  for (const page of report.pages) {
    for (const widget of page.widgets) {
      if (!isDataWidget(widget) || !isControlType(widget.type) || widget.type === "parameter") continue;
      if (!widget.urlName || !isValidUrlName(widget.urlName)) continue;
      if (!byName.has(widget.urlName)) byName.set(widget.urlName, widget);
    }
  }
  return byName;
}

export function presetUrlNames(report: Report): string[] {
  return [...namedControls(report).keys()];
}

export function filtersFromUrlPresets(
  report: Report,
  search: string | URLSearchParams,
  opts?: { today?: string; base?: FilterState },
): FilterState {
  const calendar = resolveCalendar(report);
  const today = opts?.today ?? todayIso(new Date(), calendar.timeZone);
  const filters: FilterState = opts?.base ? { ...opts.base } : filtersFromDefaults(report, today);
  const params = typeof search === "string" ? new URLSearchParams(search) : search;

  const controlsByUrlName = namedControls(report);

  for (const [key, raw] of params.entries()) {
    const widget = controlsByUrlName.get(key);
    if (!widget) continue;
    const parsed = parseControlPreset(widget, fieldOfControl(report, widget), raw, { today, calendar });
    if (!parsed.ok) continue;
    if (parsed.clause === null) {
      delete filters[widget.id];
    } else {
      filters[widget.id] = {
        dataSourceId: widget.dataSourceId,
        sourceWidgetId: widget.id,
        ...(widget.targetWidgetIds !== undefined && { targetWidgetIds: [...widget.targetWidgetIds] }),
        clause: parsed.clause,
      };
    }
  }

  return filters;
}

export function encodeFilterPresets(
  report: Report,
  filters: FilterState,
  opts?: { today?: string },
): URLSearchParams {
  const calendar = resolveCalendar(report);
  const today = opts?.today ?? todayIso(new Date(), calendar.timeZone);
  const defaults = filtersFromDefaults(report, today);
  const params = new URLSearchParams();

  for (const [urlName, widget] of namedControls(report)) {
    const currentClause = filters[widget.id]?.clause ?? null;
    const defaultClause = defaults[widget.id]?.clause ?? null;
    if (clausesEqual(widget, currentClause, defaultClause)) continue;

    const encoded = encodeControlPreset(widget, fieldOfControl(report, widget), currentClause, { today, calendar });
    if (encoded !== null) params.set(urlName, encoded);
  }

  return params;
}

export function buildUrlWithPresets(
  baseUrl: string,
  report: Report,
  filters: FilterState,
  opts?: { today?: string },
): string {
  const query = encodeFilterPresets(report, filters, opts).toString();
  const hashIdx = baseUrl.indexOf("#");
  const withoutHash = hashIdx === -1 ? baseUrl : baseUrl.slice(0, hashIdx);
  const hash = hashIdx === -1 ? "" : baseUrl.slice(hashIdx);
  const queryIdx = withoutHash.indexOf("?");
  const basePath = queryIdx === -1 ? withoutHash : withoutHash.slice(0, queryIdx);
  return query ? `${basePath}?${query}${hash}` : `${basePath}${hash}`;
}

type AddressParts = { pathname: string; search: string; hash: string };

/** Appending `?region=EMEA` to a `/r/<id>#view` link puts the query after the hash. */
const VIEW_HASH_QUERY = /^#view\?/i;

export function viewHashPresets(hash: string): URLSearchParams {
  return new URLSearchParams(VIEW_HASH_QUERY.test(hash) ? hash.slice(hash.indexOf("?") + 1) : "");
}

/** On a key both the `#view?…` hash and the real query string set, the real query string wins. */
export function presetParamsFromLocation(location: Pick<AddressParts, "search" | "hash">): URLSearchParams {
  const params = viewHashPresets(location.hash);
  const real = new URLSearchParams(location.search);
  for (const key of new Set(real.keys())) params.delete(key);
  for (const [key, value] of real) params.append(key, value);
  return params;
}

/**
 * A control back at its default has no key; unrelated params are kept. `managedKeys` (such as a control's previous URL
 * name) are dropped too. A `#view?…` address is normalised to `?…#view`.
 */
export function addressWithPresets(
  location: AddressParts,
  report: Report,
  filters: FilterState,
  opts?: { today?: string; managedKeys?: Iterable<string> },
): string {
  const params = presetParamsFromLocation(location);
  for (const key of presetUrlNames(report)) params.delete(key);
  for (const key of opts?.managedKeys ?? []) params.delete(key);
  for (const [key, value] of encodeFilterPresets(report, filters, opts)) params.append(key, value);
  const query = params.toString();
  const hash = VIEW_HASH_QUERY.test(location.hash) ? location.hash.slice(0, location.hash.indexOf("?")) : location.hash;
  return `${location.pathname}${query ? `?${query}` : ""}${hash}`;
}
