/**
 * Strict on purpose: every non-blank sampled value must fit the type, otherwise the column falls back to text.
 * Order of attempts: boolean, number, date, text.
 */
import type { Field, FieldRole, FieldType } from "../document/types";
import { calculatedFieldFits, isCoordinateSemantic, semanticOf, typeOptionPatch, type FieldTypeOption } from "../document/fieldSemantics";
import { matchCountry } from "../geo/countries";
import { parseLatLong } from "../geo/latlong";
import { normalizeGeoName } from "../geo/normalize";
import { guessRegionCountry, matchRegion, regionsByCountry } from "../geo/regions";
import type { RegionRecord } from "../geo/types";
import { isCalculatedField } from "../query/formula";

export const NULL_TOKEN_LIST = ["", "n/a", "na", "#n/a", "null", "nan", "none", "nil", "-", "--", "—"] as const;
const NULL_TOKENS: ReadonlySet<string> = new Set(NULL_TOKEN_LIST);

export function isBlank(v: string | null | undefined): boolean {
  if (v == null) return true;
  return NULL_TOKENS.has(v.trim().toLowerCase());
}

function nonBlank(values: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  for (const v of values) if (!isBlank(v)) out.push((v as string).trim());
  return out;
}

export function slugify(name: string): string {
  let s = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48)
    .replace(/_+$/g, "");
  if (!s) s = "column";
  if (/^[0-9]/.test(s)) s = `c_${s}`;
  return s;
}

export function uniqueSlug(name: string, taken: ReadonlySet<string>): string {
  const base = slugify(name);
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}_${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

const TRUE_WORDS = new Set(["true", "yes"]);
const FALSE_WORDS = new Set(["false", "no"]);
const TRUE_LETTERS = new Set(["t", "y"]);
const FALSE_LETTERS = new Set(["f", "n"]);

/**
 * 1/0 alone is a number column on purpose. Single-letter tokens need both a true and a false value present, so a
 * column that is all "F" is not boolean.
 */
export function detectBoolean(values: readonly (string | null | undefined)[]): boolean {
  const vals = nonBlank(values);
  if (vals.length === 0) return false;
  let sawTrue = false;
  let sawFalse = false;
  let sawWordToken = false;
  for (const raw of vals) {
    const v = raw.toLowerCase();
    if (TRUE_WORDS.has(v)) {
      sawTrue = true;
      sawWordToken = true;
    } else if (FALSE_WORDS.has(v)) {
      sawFalse = true;
      sawWordToken = true;
    } else if (TRUE_LETTERS.has(v)) sawTrue = true;
    else if (FALSE_LETTERS.has(v)) sawFalse = true;
    else return false;
  }
  return sawWordToken || (sawTrue && sawFalse);
}

const CURRENCY_SYMBOLS = /[$€£¥₹₽₩₺₪฿₫₴]/g;
const CURRENCY_CODES =
  /(?<![A-Za-z])(?:USD|EUR|GBP|CHF|JPY|AUD|CAD|NZD|CNY|INR|SEK|NOK|DKK|PLN|BRL|MXN)(?![A-Za-z])/gi;
const DOLLAR_PREFIX = /(?<![A-Za-z])(?:AU|A|NZ|CA|C|US|HK|S|R|MX)\$/g;
const DOLLAR_PREFIX_CODES: Record<string, string> = {
  AU: "AUD", A: "AUD", NZ: "NZD", CA: "CAD", C: "CAD", US: "USD", HK: "HKD", S: "SGD", R: "BRL", MX: "MXN",
};
const SYMBOL_CODES: Record<string, string> = {
  $: "USD", "€": "EUR", "£": "GBP", "¥": "JPY", "₹": "INR", "₽": "RUB", "₩": "KRW", "₺": "TRY", "₪": "ILS", "฿": "THB",
  "₫": "VND", "₴": "UAH",
};
const GROUP_SPACES = "[ \\u00a0\\u202f'’]";

type NumberStyle = "en" | "de" | "any";

const RE_INT = /^\d+$/;
const RE_SPACE_GROUPED = new RegExp(`^\\d{1,3}(?:${GROUP_SPACES}\\d{3})+(?:([.,])\\d+)?$`);
const RE_COMMA_GROUPED = /^\d{1,3}(?:,\d{3})+$/;
const RE_COMMA_GROUPED_DEC = /^\d{1,3}(?:,\d{3})+\.\d+$/;
const RE_DOT_GROUPED = /^\d{1,3}(?:\.\d{3})+$/;
const RE_DOT_GROUPED_DEC = /^\d{1,3}(?:\.\d{3})+,\d+$/;
const RE_DOT_DECIMAL = /^\d*\.\d+$/;
const RE_COMMA_DECIMAL = /^\d*,\d+$/;
const RE_SCI = /^\d+(?:\.\d+)?[eE][+-]?\d+$/;

/**
 * `any` = no separator or an inherently ambiguous one ("1,234" is 1234 in en and 1.234 in de).
 * Integers with leading zeros like "007" are codes, not numbers.
 */
function classifyNumber(raw: string): NumberStyle | null {
  let t = raw.trim();
  if (/^\(.*\)$/.test(t)) t = t.slice(1, -1); // accounting negative
  t = t.replace(DOLLAR_PREFIX, "").replace(CURRENCY_SYMBOLS, "").replace(CURRENCY_CODES, "").replace(/%/g, "").trim();
  const sign = /^[+-]/.exec(t);
  if (sign) t = t.slice(1).trim();
  if (!t) return null;

  if (RE_INT.test(t)) return t.length > 1 && t.startsWith("0") ? null : "any";
  const sp = RE_SPACE_GROUPED.exec(t);
  if (sp) return sp[1] === "." ? "en" : sp[1] === "," ? "de" : "any";
  if (RE_COMMA_GROUPED.test(t)) {
    if (t.startsWith("0")) return "de"; // "0,123"
    return t.split(",").length > 2 ? "en" : "any";
  }
  if (RE_COMMA_GROUPED_DEC.test(t)) return "en";
  if (RE_DOT_GROUPED.test(t)) {
    if (t.startsWith("0")) return "en"; // "0.123"
    return t.split(".").length > 2 ? "de" : "any";
  }
  if (RE_DOT_GROUPED_DEC.test(t)) return "de";
  if (RE_DOT_DECIMAL.test(t)) return "en";
  if (RE_COMMA_DECIMAL.test(t)) return "de";
  if (RE_SCI.test(t)) return "en";
  return null;
}

export type NumberDetection = { decimalSeparator: "." | "," };

/**
 * Mixed conventions (some values only valid in en, some only in de) are rejected. Ambiguous values ("1,234") default
 * to "." unless another value decides.
 */
export function detectNumber(values: readonly (string | null | undefined)[]): NumberDetection | null {
  const vals = nonBlank(values);
  if (vals.length === 0) return null;
  let en = 0;
  let de = 0;
  for (const v of vals) {
    const c = classifyNumber(v);
    if (c === null) return null;
    if (c === "en") en++;
    else if (c === "de") de++;
  }
  if (en > 0 && de > 0) return null;
  return { decimalSeparator: de > 0 ? "," : "." };
}

const MARKED_SHARE = 0.8;

function currencyMarker(v: string): string | null {
  const prefixed = new RegExp(DOLLAR_PREFIX.source).exec(v);
  if (prefixed) return DOLLAR_PREFIX_CODES[prefixed[0].slice(0, -1)] ?? null;
  const code = new RegExp(CURRENCY_CODES.source, "i").exec(v);
  if (code) return code[0].toUpperCase();
  const symbol = new RegExp(CURRENCY_SYMBOLS.source).exec(v);
  return symbol ? (SYMBOL_CODES[symbol[0]] ?? null) : null;
}

/** A bare `$` is USD. Call it only on columns `detectNumber` accepted. */
export function detectCurrencyCode(values: readonly (string | null | undefined)[]): string | null {
  const vals = nonBlank(values);
  if (vals.length === 0) return null;
  let found: string | null = null;
  let marked = 0;
  for (const v of vals) {
    const code = currencyMarker(v);
    if (code === null) continue;
    if (found !== null && code !== found) return null;
    found = code;
    marked++;
  }
  return marked >= vals.length * MARKED_SHARE ? found : null;
}

function detectPercent(values: readonly (string | null | undefined)[]): boolean {
  const vals = nonBlank(values);
  return vals.length > 0 && vals.filter((v) => /%\)?$/.test(v)).length >= vals.length * MARKED_SHARE;
}

const headerWords = (sourceName: string): string[] =>
  sourceName.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

function headerIs(words: string[], names: ReadonlySet<string>): boolean {
  const core = words.at(-1) === "name" ? words.slice(0, -1) : words;
  return core.length === 1 && names.has(core[0]!);
}

const REGION_HEADERS: ReadonlySet<string> = new Set(["state", "province", "territory", "county"]);
/** Headers that name a geo region only when the values do too: a sales "Region" is usually North/South or EMEA/APAC. */
const REGION_VALUE_HEADERS: ReadonlySet<string> = new Set(["region"]);
const CITY_HEADERS: ReadonlySet<string> = new Set(["city", "town", "suburb", "locality"]);
const LAT_HEADERS: ReadonlySet<string> = new Set(["lat", "latitude"]);
const LONG_HEADERS: ReadonlySet<string> = new Set(["lng", "lon", "long", "longitude"]);
const COUNTRY_WORDS: ReadonlySet<string> = new Set(["country", "countries", "nation", "iso"]);
const URL_RE = /^https?:\/\/\S+$/i;
const IMAGE_PATH_RE = /\.(?:png|jpe?g|gif|webp|svg|avif)$/i;
const TEXT_SEMANTIC_SHARE = 0.8;

function numberSemantic(
  sourceName: string,
  vals: readonly (string | null | undefined)[],
  decimalSeparator: "." | ",",
): Pick<Field, "semantic" | "currency"> {
  const currency = detectCurrencyCode(vals);
  if (currency) return { semantic: "currency", currency };
  if (detectPercent(vals)) return { semantic: "percent" };
  const last = headerWords(sourceName).at(-1) ?? "";
  const coordinate = LAT_HEADERS.has(last) ? { semantic: "latitude" as const, max: 90 } : LONG_HEADERS.has(last) ? { semantic: "longitude" as const, max: 180 } : null;
  if (coordinate) {
    const nums = nonBlank(vals).map((v) => Number(decimalSeparator === "," ? v.replace(/\./g, "").replace(",", ".") : v));
    if (nums.length > 0 && nums.every((n) => Number.isFinite(n) && Math.abs(n) <= coordinate.max)) return { semantic: coordinate.semantic };
  }
  return {};
}

/** Without `regions`, a "Region" header stays text. */
export type InferenceGeo = { regions?: readonly RegionRecord[] };

/** So callers load the region gazetteer only when a "Region" header can use it. */
export function needsRegionIndex(headers: readonly string[]): boolean {
  return headers.some((h) => headerIs(headerWords(h), REGION_VALUE_HEADERS));
}

/** Words that make up sales-territory names ("North", "South-East", "Central", "Midwest"), which some countries also use. */
const COMPASS_WORDS: ReadonlySet<string> = new Set([
  "north", "south", "east", "west", "northern", "southern", "eastern", "western", "northeast", "northwest", "southeast",
  "southwest", "northeastern", "northwestern", "southeastern", "southwestern", "central", "centre", "center", "mid",
  "middle", "midwest", "upper", "lower", "inner", "outer", "region", "province", "zone", "area", "district", "territory",
]);
const isCompassName = (value: string): boolean => normalizeGeoName(value).split(" ").every((w) => COMPASS_WORDS.has(w));

/**
 * Compass names never count as a match (Cameroon has North and South regions, Rwanda Northern and Southern provinces),
 * so a sales "Region" of North/South/East/West stays text.
 */
function namesRegions(distinct: readonly string[], regions: readonly RegionRecord[]): boolean {
  const evidence = distinct.filter((v) => !isCompassName(v));
  const country = guessRegionCountry(evidence, regions);
  const list = country ? regionsByCountry(regions).get(country) : undefined;
  if (!list) return false;
  return evidence.filter((v) => matchRegion(v, list) !== null).length * 2 > distinct.length;
}

/**
 * Country codes count only under a country header (two-letter codes are too often something else); states and cities
 * only by header (their values are too ambiguous to tell apart from other names).
 */
function textSemantic(sourceName: string, values: readonly (string | null | undefined)[], geo: InferenceGeo = {}): Field["semantic"] {
  const vals = nonBlank(values);
  const words = headerWords(sourceName);
  // A State or City header decides before the values do: "Georgia" under "State" is the US state, not the country.
  if (headerIs(words, REGION_HEADERS)) return "region";
  if (headerIs(words, CITY_HEADERS)) return "city";
  if (vals.length === 0) return undefined;
  if (geo.regions && headerIs(words, REGION_VALUE_HEADERS) && namesRegions([...new Set(vals)], geo.regions)) return "region";
  const share = (n: number, of = vals.length) => n >= of * TEXT_SEMANTIC_SHARE;
  const urls = vals.filter((v) => URL_RE.test(v));
  if (share(urls.length)) {
    const images = urls.filter((v) => IMAGE_PATH_RE.test(v.replace(/[?#].*$/, "")));
    return share(images.length, urls.length) ? "image" : "url";
  }
  // Pairs of whole numbers ("18, 24" age bands, "12,50" decimal-comma prices) parse as coordinates too, so values must
  // look like coordinates (decimals on both sides) unless the header says the column holds locations.
  const locationHeader = words.some((w) => LOCATION_WORDS.has(w));
  if (share(vals.filter((v) => parseLatLong(v) !== null && (locationHeader || COORDINATE_PAIR_RE.test(v))).length)) return "latlong";
  const distinct = [...new Set(vals)];
  const matches = distinct.map((v) => matchCountry(v)?.via);
  const byName = matches.filter((via) => via === "name").length;
  const any = matches.filter(Boolean).length;
  if (share(byName, distinct.length) || (words.some((w) => COUNTRY_WORDS.has(w)) && share(any, distinct.length))) return "country";
  return undefined;
}

const LOCATION_WORDS: ReadonlySet<string> = new Set(["location", "latlong", "latlng", "coordinates", "coords", "coordinate", "position", "geo", "point"]);
const COORDINATE_PAIR_RE = /^\(?\s*[+-]?\d+\.\d+\s*(?:[,;]\s*|\s+)[+-]?\d+\.\d+\s*\)?$/;

export type DateDetection = {
  /** strptime format; undefined = ISO (parsed with a plain cast). */
  format?: string;
  ambiguous: boolean;
};

const MONTHS = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

function monthFromName(s: string): { month: number; full: boolean } | null {
  const l = s.toLowerCase();
  const idx = MONTHS.findIndex((m) => m === l);
  if (idx >= 0) return { month: idx + 1, full: true };
  const idx3 = MONTHS.findIndex((m) => m.slice(0, 3) === l);
  if (idx3 >= 0 && l.length === 3) return { month: idx3 + 1, full: false };
  return null;
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function validYmd(y: number, m: number, d: number): boolean {
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

const TIME_RE = "(?:([T ])(\\d{1,2}):(\\d{2})(?::(\\d{2})(\\.\\d+)?)?(?:\\s?(AM|PM|am|pm))?)?";

function timePart(m: RegExpExecArray, start: number): { fmt: string; ok: boolean } {
  const sep = m[start];
  if (!sep) return { fmt: "", ok: true };
  const h = Number(m[start + 1]);
  const min = Number(m[start + 2]);
  const sec = m[start + 3];
  const frac = m[start + 4];
  const ampm = m[start + 5];
  const ok = min <= 59 && (sec === undefined || Number(sec) <= 59) && (ampm ? h >= 1 && h <= 12 : h <= 23);
  const hour = ampm ? "%I" : "%H";
  let fmt = `${sep}${hour}:%M`;
  if (sec !== undefined) fmt += ":%S";
  if (frac) fmt += ".%f";
  if (ampm) fmt += " %p";
  return { fmt, ok };
}

const ISO_RE = new RegExp(
  `^(\\d{4})-(\\d{1,2})-(\\d{1,2})(?:([T ])(\\d{1,2}):(\\d{2})(?::(\\d{2})(?:\\.\\d+)?)?(?:\\s?(?:Z|[+-]\\d{2}(?::?\\d{2})?))?)?$`,
);
const NUM_DATE_RE = new RegExp(`^(\\d{1,4})([/.\\-])(\\d{1,2})\\2(\\d{1,4})${TIME_RE}$`);
const NAMED_DMY_RE = new RegExp(`^(\\d{1,2})([ \\-])([A-Za-z]{3,9})\\2(\\d{4})${TIME_RE}$`);
const NAMED_MDY_RE = new RegExp(`^([A-Za-z]{3,9}) (\\d{1,2})(,?) (\\d{4})${TIME_RE}$`);

type DateShape =
  | { family: "iso" }
  | { family: string; fixedFormat: string }
  | { family: string; dm: { a: number; b: number; y: number; sep: string; yearFmt: "%Y" | "%y"; time: string } };

function parseDateShape(v: string): DateShape | null {
  const iso = ISO_RE.exec(v);
  if (iso) {
    const [y, mo, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
    if (!validYmd(y, mo, d)) return null;
    if (iso[4] && Number(iso[5]) > 23) return null;
    return { family: "iso" };
  }

  const num = NUM_DATE_RE.exec(v);
  if (num) {
    const [p1, sep, p2, p3] = [num[1]!, num[2]!, num[3]!, num[4]!];
    const time = timePart(num, 5);
    if (!time.ok) return null;
    if (p1.length === 4 && p3.length <= 2) {
      // YYYY/MM/DD or YYYY.MM.DD (YYYY-MM-DD was handled as ISO above)
      if (sep === "-") return null;
      if (!validYmd(Number(p1), Number(p2), Number(p3))) return null;
      const fmt = `%Y${sep}%m${sep}%d${time.fmt}`;
      return { family: `ymd|${fmt}`, fixedFormat: fmt };
    }
    if (p1.length <= 2 && (p3.length === 4 || (p3.length === 2 && p1.length === 2 && p2.length === 2))) {
      const yearFmt = p3.length === 4 ? "%Y" : "%y";
      const y = p3.length === 4 ? Number(p3) : 2000 + Number(p3);
      return {
        family: `dm|${sep}|${yearFmt}|${time.fmt}`,
        dm: { a: Number(p1), b: Number(p2), y, sep, yearFmt, time: time.fmt },
      };
    }
    return null;
  }

  const dmy = NAMED_DMY_RE.exec(v);
  if (dmy) {
    const mon = monthFromName(dmy[3]!);
    const time = timePart(dmy, 5);
    if (!mon || !time.ok || !validYmd(Number(dmy[4]), mon.month, Number(dmy[1]))) return null;
    const sep = dmy[2]!;
    const fmt = `%d${sep}${mon.full ? "%B" : "%b"}${sep}%Y${time.fmt}`;
    return { family: `named|${fmt}`, fixedFormat: fmt };
  }

  const mdy = NAMED_MDY_RE.exec(v);
  if (mdy) {
    const mon = monthFromName(mdy[1]!);
    const time = timePart(mdy, 5);
    if (!mon || !time.ok || !validYmd(Number(mdy[4]), mon.month, Number(mdy[2]))) return null;
    const fmt = `${mon.full ? "%B" : "%b"} %d${mdy[3]} %Y${time.fmt}`;
    return { family: `named|${fmt}`, fixedFormat: fmt };
  }
  return null;
}

/** When day/month order cannot be decided from the values, the result is day-first with `ambiguous: true`. */
export function detectDate(values: readonly (string | null | undefined)[]): DateDetection | null {
  const vals = nonBlank(values);
  if (vals.length === 0) return null;

  let family: string | null = null;
  let fixedFormat: string | undefined;
  let dmyOk = true;
  let mdyOk = true;
  let dm: { sep: string; yearFmt: string; time: string } | undefined;

  for (const v of vals) {
    const shape = parseDateShape(v);
    if (!shape) return null;
    if (family === null) family = shape.family;
    else if (family !== shape.family) return null;
    if ("fixedFormat" in shape) fixedFormat = shape.fixedFormat;
    else if ("dm" in shape) {
      const { a, b, y } = shape.dm;
      dm = shape.dm;
      if (!validYmd(y, b, a)) dmyOk = false;
      if (!validYmd(y, a, b)) mdyOk = false;
      if (!dmyOk && !mdyOk) return null;
    }
  }

  if (family === "iso") return { ambiguous: false };
  if (fixedFormat) return { format: fixedFormat, ambiguous: false };
  if (!dm) return null;

  const make = (order: "dmy" | "mdy") =>
    order === "dmy"
      ? `%d${dm.sep}%m${dm.sep}${dm.yearFmt}${dm.time}`
      : `%m${dm.sep}%d${dm.sep}${dm.yearFmt}${dm.time}`;

  if (dmyOk && mdyOk) {
    // Dotted dates are DD.MM.YYYY in practice; only slash/dash are genuinely ambiguous.
    return { format: make("dmy"), ambiguous: dm.sep !== "." };
  }
  return { format: make(dmyOk ? "dmy" : "mdy"), ambiguous: false };
}

export function isDateAmbiguous(values: readonly (string | null | undefined)[]): boolean {
  return detectDate(values)?.ambiguous === true;
}

const ID_LIKE_NAME =
  /(?:^|[\s_\-.])(?:id|uuid|guid|key|zip|zipcode|postcode|postal|code|phone|year|yr|fy|month|quarter|week|day)$/i;
const CAMEL_ID = /[a-z]Id$/; // OrderId (case-sensitive so "Paid" does not match)

export function isIdLikeName(name: string): boolean {
  const n = name.trim();
  return ID_LIKE_NAME.test(n) || CAMEL_ID.test(n);
}

function defaultRole(type: FieldType, sourceName: string): FieldRole {
  return type === "number" && !isIdLikeName(sourceName) ? "metric" : "dimension";
}

function displayName(sourceName: string): string {
  const header = sourceName.trim().replace(/\s+/g, " ");
  if (header.includes(" ") && /\p{Lu}/u.test(header) && /\p{Ll}/u.test(header)) return header;
  const words = header
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
    .split(/[ _-]+/)
    .filter(Boolean);
  if (!words.length) return sourceName;
  const sentence = words.map((word) => /\p{Lu}/u.test(word) && !/\p{Ll}/u.test(word) ? word : word.toLowerCase()).join(" ");
  return sentence.replace(/^\p{L}/u, (letter) => letter.toUpperCase());
}

export type InferredField = { field: Field; ambiguous: boolean };

export function inferFieldDetailed(
  sourceName: string,
  sampleValues: readonly (string | null | undefined)[],
  takenIds: ReadonlySet<string> = new Set(),
  geo: InferenceGeo = {},
): InferredField {
  const id = uniqueSlug(sourceName, takenIds);
  const base = { id, sourceName, name: displayName(sourceName) };

  if (detectBoolean(sampleValues)) {
    return { field: { ...base, type: "boolean", role: "dimension" }, ambiguous: false };
  }
  const num = detectNumber(sampleValues);
  if (num) {
    const semantic = numberSemantic(sourceName, sampleValues, num.decimalSeparator);
    // A coordinate is a place, not an amount: it groups rows and is never summed.
    const role = isCoordinateSemantic(semantic.semantic) ? "dimension" : defaultRole("number", sourceName);
    const field: Field = { ...base, type: "number", role, decimalSeparator: num.decimalSeparator, ...semantic };
    if (role === "metric") field.defaultAgg = "sum";
    return { field, ambiguous: false };
  }
  const date = detectDate(sampleValues);
  if (date) {
    const field: Field = { ...base, type: "date", role: "dimension" };
    if (date.format) field.dateFormat = date.format;
    if (date.ambiguous) field.dateFormatAmbiguous = true;
    return { field, ambiguous: date.ambiguous };
  }
  const field: Field = { ...base, type: "text", role: "dimension" };
  const semantic = textSemantic(sourceName, sampleValues, geo);
  if (semantic) field.semantic = semantic;
  return { field, ambiguous: false };
}

export function inferField(
  sourceName: string,
  sampleValues: readonly (string | null | undefined)[],
  takenIds?: ReadonlySet<string>,
  geo?: InferenceGeo,
): Field {
  return inferFieldDetailed(sourceName, sampleValues, takenIds, geo).field;
}

/** Pass the region gazetteer as `geo` when `needsRegionIndex(headers)`, or a "Region" column stays text. */
export function inferFields(
  headers: readonly string[],
  sampleColumns: readonly (readonly (string | null)[])[],
  reservedIds: ReadonlySet<string> = new Set(),
  geo?: InferenceGeo,
): Field[] {
  const taken = new Set(reservedIds);
  return headers.map((h, i) => {
    const f = inferField(h, sampleColumns[i] ?? [], taken, geo);
    taken.add(f.id);
    return f;
  });
}

/** The patch holds every type-specific key (undefined = clear it) so stale settings do not linger. */
export function fieldDefaultsForType(
  type: FieldType,
  sourceName: string,
  sampleValues: readonly (string | null | undefined)[],
): Partial<Field> {
  const patch: Partial<Field> = {
    type,
    role: defaultRole(type, sourceName),
    dateFormat: undefined,
    dateFormatAmbiguous: undefined,
    decimalSeparator: undefined,
    defaultAgg: undefined,
    semantic: undefined,
  };
  if (type === "number") {
    patch.decimalSeparator = detectNumber(sampleValues)?.decimalSeparator ?? ".";
    if (patch.role === "metric") patch.defaultAgg = "sum";
  } else if (type === "date") {
    const d = detectDate(sampleValues);
    patch.dateFormat = d ? d.format : undefined;
    if (d?.ambiguous) patch.dateFormatAmbiguous = true;
  }
  return patch;
}

export function fieldDefaultsForTypeOption(
  option: FieldTypeOption,
  field: Field,
  sampleValues: readonly (string | null | undefined)[],
  { aggregated = false }: { aggregated?: boolean } = {},
): Partial<Field> {
  const { type, semantic } = typeOptionPatch(option);
  // The Type picker only lists fitting entries for a calculated field; this guards the same rule.
  if (isCalculatedField(field) && !calculatedFieldFits(option, field, aggregated)) return {};
  const patch: Partial<Field> = type === field.type ? { semantic } : { ...fieldDefaultsForType(type, field.sourceName, sampleValues), semantic };
  if (semantic === "currency" && field.currency === undefined) {
    const code = detectCurrencyCode(sampleValues);
    if (code) patch.currency = code;
  }
  if (isCoordinateSemantic(semantic)) {
    patch.role = "dimension";
    patch.defaultAgg = undefined;
  }
  return patch;
}

export function schemaSignature(fields: readonly Field[]): string {
  return JSON.stringify(
    fields.filter((f) => !isCalculatedField(f)).map((f) => {
      const entry: (string | null)[] = [f.id, f.sourceName, f.type, f.dateFormat ?? null, f.decimalSeparator ?? null];
      // Only a percent field's cast differs (it divides "12.5%" by 100); every other entry must stay unchanged so
      // existing typed snapshots keep matching.
      if (semanticOf(f) === "percent") entry.push("%");
      return entry;
    }),
  );
}

/** Matches by `sourceName`. Ids of existing fields never change: widgets reference them. */
export function mergeInferredFields(existing: readonly Field[], inferred: readonly Field[]): Field[] {
  const bySource = new Map(existing.filter((f) => !isCalculatedField(f)).map((f) => [f.sourceName, f]));
  const usedIds = new Set(existing.map((f) => f.id));
  const mergedFields = inferred.map((inf) => {
    const old = bySource.get(inf.sourceName);
    if (!old) {
      if (!usedIds.has(inf.id)) {
        usedIds.add(inf.id);
        return inf;
      }
      const id = uniqueSlug(inf.sourceName, usedIds);
      usedIds.add(id);
      return { ...inf, id };
    }
    if (old.typeOverridden) return old;
    const merged: Field = { ...inf, id: old.id, name: old.name };
    if (old.description !== undefined) merged.description = old.description;
    if (old.numberFormat !== undefined) merged.numberFormat = old.numberFormat;
    if (old.currency !== undefined) merged.currency = old.currency;
    // The author's role stands, except on a field that only now becomes a latitude or longitude (an older report with a
    // summed Latitude metric): it takes the inferred dimension role, as a new source would.
    const becameCoordinate = isCoordinateSemantic(semanticOf(inf)) && !isCoordinateSemantic(semanticOf(old));
    if (old.type === inf.type && !becameCoordinate) merged.role = old.role;
    return merged;
  });
  return [...mergedFields, ...existing.filter(isCalculatedField)];
}

export function countChangedFields(before: readonly Field[], after: readonly Field[]): number {
  const sig = (f: Field) =>
    JSON.stringify([f.type, f.role, f.dateFormat ?? null, f.decimalSeparator ?? null, Boolean(f.dateFormatAmbiguous), f.semantic ?? null]);
  const oldBySource = new Map(before.filter((f) => !isCalculatedField(f)).map((f) => [f.sourceName, sig(f)]));
  const newBySource = new Map(after.filter((f) => !isCalculatedField(f)).map((f) => [f.sourceName, sig(f)]));
  let changed = 0;
  for (const [name, s] of newBySource) {
    if (oldBySource.get(name) !== s) changed++;
  }
  for (const name of oldBySource.keys()) {
    if (!newBySource.has(name)) changed++;
  }
  return changed;
}
