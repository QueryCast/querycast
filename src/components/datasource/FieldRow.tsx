import { changeFieldTypeOption } from "../../data/actions";
import type { DataSource, Field, FieldRole } from "../../document/types";
import {
  calculatedFieldFits,
  currencyCodeInput,
  isCoordinateSemantic,
  isGeoSemantic,
  MAX_DESCRIPTION_LENGTH,
  semanticOf,
  TYPE_OPTION_GROUPS,
  typeOptionOf,
  type FieldTypeOption,
} from "../../document/fieldSemantics";
import { useDocumentStore } from "../../document/store";
import { FieldTypeIcon } from "../FieldTypeIcon";
import { NumberFormatSelect } from "../ui/NumberFormatSelect";
import { DateFormatControl } from "./DateFormatControl";
import { GeoFieldBadge } from "./GeoFieldBadge";

const inputCls =
  "h-7 w-full rounded-md border border-zinc-200 bg-white px-2 text-[13px] text-zinc-900 outline-none hover:border-zinc-300 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100";

const ROLES: FieldRole[] = ["dimension", "metric"];

/** Grid template shared with the header row in FieldTable (md+; stacked cards on narrow phones). */
export const FIELD_GRID = "md:grid md:grid-cols-[minmax(0,1.1fr)_minmax(0,1.3fr)_7rem_7rem_minmax(0,1.4fr)] md:items-start md:gap-3";

export function FieldRow({
  ds,
  field,
  formula,
  aggregated = false,
  unparsed,
}: {
  ds: DataSource;
  field: Field;
  formula?: string;
  /** An aggregated calculated field is always a metric. */
  aggregated?: boolean;
  unparsed: number;
}) {
  const dsId = ds.id;
  const updateField = useDocumentStore((s) => s.updateField);
  const patch = (p: Partial<Field>, coalesceKey?: string) =>
    updateField(dsId, field.id, p, coalesceKey ? { coalesceKey } : undefined);

  const calculated = formula !== undefined;
  const sourceLabel = calculated ? field.id : field.sourceName;
  const semantic = semanticOf(field);
  const groups = TYPE_OPTION_GROUPS.map((g) => ({ ...g, options: calculated ? g.options.filter((o) => calculatedFieldFits(o.value, field, aggregated)) : g.options })).filter(
    (g) => g.options.length > 0,
  );

  return (
    <div className={`flex flex-col gap-2 border-b border-zinc-100 px-3 py-3 last:border-0 ${FIELD_GRID} md:px-4 md:py-2`}>
      <div className="flex h-7 min-w-0 items-center gap-2">
        <FieldTypeIcon type={field.type} role={field.role} semantic={semantic} />
        <span className="truncate text-xs text-zinc-500" title={formula ?? sourceLabel}>
          {formula ?? sourceLabel}
        </span>
      </div>

      <div className="flex min-w-0 flex-col gap-1">
        <input
          className={inputCls}
          value={field.name}
          aria-label={`Display name for ${sourceLabel}`}
          onChange={(e) => patch({ name: e.target.value }, `field:${field.id}:name`)}
          onBlur={() => {
            if (!field.name.trim()) patch({ name: sourceLabel });
          }}
        />
        <input
          className={`${inputCls} h-6 border-transparent text-xs text-zinc-600 placeholder:text-zinc-400 hover:border-zinc-200`}
          value={field.description ?? ""}
          placeholder="Add a description"
          maxLength={MAX_DESCRIPTION_LENGTH}
          aria-label={`Description for ${field.name}`}
          title={field.description}
          onChange={(e) => patch({ description: e.target.value === "" ? undefined : e.target.value }, `field:${field.id}:description`)}
        />
      </div>

      <div className="grid grid-cols-2 gap-2 md:contents">
        <select
          className={inputCls}
          disabled={calculated && groups.flatMap((g) => g.options).length < 2}
          value={typeOptionOf(field)}
          aria-label={`Type for ${field.name}`}
          onChange={(e) => void changeFieldTypeOption(dsId, field.id, e.target.value as FieldTypeOption)}
        >
          {groups.map((g) =>
            g.label === null ? (
              g.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))
            ) : (
              <optgroup key={g.label} label={g.label}>
                {g.options.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </optgroup>
            ),
          )}
        </select>

        <select
          className={inputCls}
          disabled={aggregated}
          title={aggregated ? "An aggregated field can only be used as a metric" : undefined}
          value={field.role}
          aria-label={`Role for ${field.name}`}
          onChange={(e) => {
            const role = e.target.value as FieldRole;
            patch({ role, defaultAgg: role === "metric" && field.type === "number" ? (field.defaultAgg ?? "sum") : field.defaultAgg });
          }}
        >
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {r[0]!.toUpperCase() + r.slice(1)}
            </option>
          ))}
        </select>
      </div>

      <div className="flex min-w-0 flex-col gap-1">
        {field.type === "date" && !calculated && <DateFormatControl field={field} onChange={patch} />}
        {field.type === "number" && !calculated && (
          <select
            className={inputCls}
            value={field.decimalSeparator ?? "."}
            aria-label={`Decimal separator for ${field.name}`}
            onChange={(e) => patch({ decimalSeparator: e.target.value as "." | "," })}
          >
            <option value=".">Decimal point · 1,234.56</option>
            <option value=",">Decimal comma · 1.234,56</option>
          </select>
        )}
        {semantic === "currency" && field.numberFormat === undefined && (
          <label className="flex h-7 items-center justify-between gap-2 text-xs text-zinc-600">
            Currency code
            <input
              aria-label={`Currency for ${field.name}`}
              className="h-7 w-16 rounded-md border border-zinc-200 bg-white px-2 text-xs uppercase"
              placeholder="USD"
              maxLength={3}
              value={field.currency ?? ""}
              onChange={(e) => patch({ currency: currencyCodeInput(e.target.value) }, `field:${field.id}:currency`)}
            />
          </label>
        )}
        {field.type === "number" && (
          <NumberFormatSelect
            settings={field}
            forLabel={field.name}
            inheritLabel={
              semantic === "currency"
                ? `Currency (${field.currency ?? "USD"})`
                : semantic === "percent"
                  ? "Percent"
                  : isCoordinateSemantic(semantic)
                    ? "Coordinate (4 decimals)"
                    : "Use chart format"
            }
            onChange={(settings, typing) => {
              // A currency field keeps its code whenever its format is something other than an explicit currency (the
              // code is what the default uses). Typing in the code box itself must still be able to clear it.
              const next = !typing && semantic === "currency" && settings.numberFormat !== "currency" ? { numberFormat: settings.numberFormat } : settings;
              patch(next, typing ? `field:${field.id}:currency` : undefined);
            }}
          />
        )}
        {isGeoSemantic(semantic) && <GeoFieldBadge ds={ds} field={field} semantic={semantic} />}
        {semantic === "url" && <span className="flex min-h-7 items-center text-xs text-zinc-500">Shown as a link in tables</span>}
        {semantic === "image" && (
          <span className="flex min-h-7 items-center text-xs leading-snug text-zinc-500">
            Shown as a thumbnail in tables. Images load from the addresses in the data.
          </span>
        )}
        {field.type === "text" && semantic === undefined && <span className="flex h-7 items-center text-xs text-zinc-300">—</span>}
        {field.type === "boolean" && (
          <span className="flex h-7 items-center text-xs text-zinc-400">true/false, yes/no, y/n, t/f</span>
        )}
        {calculated && field.type === "date" && <span className="flex h-7 items-center text-xs text-zinc-300">—</span>}
        {unparsed > 0 && field.type !== "text" && (
          <span
            className="inline-flex w-fit items-center gap-1 rounded bg-red-50 px-1.5 py-0.5 text-[11px] font-medium text-red-700"
            title="These values are empty after parsing. Check the type and format."
          >
            {unparsed.toLocaleString()} value{unparsed === 1 ? "" : "s"} could not be parsed
          </span>
        )}
      </div>
    </div>
  );
}
