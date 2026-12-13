import { useDocumentStore } from "../../../document/store";
import { semanticOf } from "../../../document/fieldSemantics";
import type { DataWidget, Field } from "../../../document/types";
import { matchCountry, REGION_COUNTRIES } from "../../../geo/countries";
import { usesWorldMapOnly } from "../../../widgets/charts/geoMap";
import type { ListOption } from "../../ui/ListPopover";
import { Select } from "../../ui/Select";
import { Row, Section } from "../controls";

const AUTO = "auto";

export const MAP_SCOPE_OPTIONS: ListOption[] = [
  { value: AUTO, label: "Automatic" },
  { value: "world", label: "World" },
  ...REGION_COUNTRIES.map((code) => ({ value: code, label: matchCountry(code)?.name ?? code, group: "Country" }))
    .sort((a, b) => a.label.localeCompare(b.label)),
];

// A filled map of countries always draws the world (a country map is for region fields), so it offers no choice
// instead of saving a country the map would ignore.
export function MapStyleSection({ widget, location }: { widget: DataWidget; location: Field | undefined }) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  if (usesWorldMapOnly(widget.type, location ? semanticOf(location) : undefined)) {
    return (
      <Section title="Map">
        <Row label="Map">
          <span className="text-[13px] text-zinc-700">World</span>
        </Row>
        <p role="note" className="text-xs leading-snug text-zinc-500">
          A filled map of countries always shows the world. Use a region field to fill a country&rsquo;s regions.
        </p>
      </Section>
    );
  }
  const scope = widget.style.mapScope;
  const value = scope === undefined ? AUTO : MAP_SCOPE_OPTIONS.some((o) => o.value === scope) ? scope : AUTO;
  return (
    <Section title="Map">
      <Row label="Map">
        <Select
          value={value}
          onChange={(next) =>
            updateWidget(widget.id, (w) => {
              if (next === AUTO) delete w.style.mapScope;
              else w.style.mapScope = next;
            })
          }
          options={MAP_SCOPE_OPTIONS}
          searchable
          searchPlaceholder="Search countries…"
          ariaLabel="Map"
          className="w-[156px]"
          width={220}
        />
      </Row>
    </Section>
  );
}
