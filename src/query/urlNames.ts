import { isDataWidget } from "../document/selectors";
import type { Report } from "../document/types";
import { isControlType } from "./interaction";

export const URL_NAME_MAX_LENGTH = 64;
/** Leaves room for `_2`, `_3`... suffixes. */
const SLUG_MAX_LENGTH = 48;
const URL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

export type UrlNameValidation =
  | { ok: true; value: string | undefined }
  | { ok: false; error: string };

export function isValidUrlName(value: string): boolean {
  return value.length > 0 && value.length <= URL_NAME_MAX_LENGTH && URL_NAME_PATTERN.test(value);
}

export function slugifyUrlName(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/_+$/g, "");
  return s || "control";
}

function nextFreeSuffix(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  const stem = base.slice(0, SLUG_MAX_LENGTH).replace(/[_-]+$/g, "") || "control";
  for (let i = 2; ; i++) {
    const candidate = `${stem}_${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function uniqueUrlName(name: string, taken: ReadonlySet<string>): string {
  return nextFreeSuffix(slugifyUrlName(name), taken);
}

export function disambiguateUrlName(urlName: string, taken: ReadonlySet<string>): string {
  const base = isValidUrlName(urlName) ? urlName : slugifyUrlName(urlName);
  return nextFreeSuffix(base, taken);
}

export function isAutoUrlName(urlName: string, fieldName: string): boolean {
  const slug = slugifyUrlName(fieldName);
  if (urlName === slug) return true;
  if (!urlName.startsWith(`${slug}_`)) return false;
  return /^[1-9]\d*$/.test(urlName.slice(slug.length + 1));
}

/** Auto-derived names follow the new field; customised names and unnamed controls are kept as they are. */
export function urlNameOnFieldChange(
  currentUrlName: string | undefined,
  oldFieldName: string | undefined,
  newFieldName: string | undefined,
  taken: ReadonlySet<string>,
): string | undefined {
  if (!currentUrlName) return undefined;
  if (oldFieldName === undefined || newFieldName === undefined) return currentUrlName;
  if (!isAutoUrlName(currentUrlName, oldFieldName)) return currentUrlName;
  return uniqueUrlName(newFieldName, taken);
}

export function takenUrlNames(report: Pick<Report, "pages">, excludeWidgetId?: string): Set<string> {
  const taken = new Set<string>();
  for (const page of report.pages) {
    for (const widget of page.widgets) {
      if (isDataWidget(widget) && isControlType(widget.type) && widget.type !== "parameter" && widget.id !== excludeWidgetId && widget.urlName) {
        taken.add(widget.urlName);
      }
    }
  }
  return taken;
}

/** An empty string clears the name. */
export function validateUrlName(value: string, taken: ReadonlySet<string>): UrlNameValidation {
  if (value === "") return { ok: true, value: undefined };
  if (value.length > URL_NAME_MAX_LENGTH) {
    return { ok: false, error: `URL name must be at most ${URL_NAME_MAX_LENGTH} characters.` };
  }
  if (!URL_NAME_PATTERN.test(value)) {
    return { ok: false, error: "Use lowercase letters, numbers, underscores or hyphens, starting with a letter or number." };
  }
  if (taken.has(value)) {
    return { ok: false, error: "Already used by another control in this report." };
  }
  return { ok: true, value };
}
