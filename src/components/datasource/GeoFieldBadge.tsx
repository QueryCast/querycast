import { useEffect, useState } from "react";
import type { DataSource, Field, GeoSemantic } from "../../document/types";
import { matchCountry } from "../../geo/countries";
import { loadGeoData } from "../../geo/data";
import { countUnplaced } from "../../geo/place";
import type { GeoData } from "../../geo/types";
import { useDistinctValues } from "../../hooks/useTypedTableInfo";

const NOUNS: Record<GeoSemantic, string> = {
  country: "countries",
  region: "regions",
  city: "cities",
  latlong: "lat/long pairs",
};

function countryName(a2: string): string {
  return matchCountry(a2)?.name ?? a2;
}

export function GeoFieldBadge({ ds, field, semantic }: { ds: DataSource; field: Field; semantic: GeoSemantic }) {
  const values = useDistinctValues(ds, field, true);
  const [data, setData] = useState<GeoData | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    loadGeoData().then(
      (d) => !cancelled && setData(d),
      () => !cancelled && setFailed(true),
    );
    return () => {
      cancelled = true;
    };
  }, []);
  const result = values && data ? countUnplaced(semantic, values, data) : null;

  if (failed) return <span className="text-[11px] text-zinc-400">Map data could not be loaded</span>;
  if (!result) return null;
  const where = result.country ? ` in ${countryName(result.country)}` : "";
  if (result.count === 0) {
    return (
      <span className="inline-flex w-fit items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700" data-testid="geo-badge">
        All values recognised{where}
      </span>
    );
  }
  const more = result.count > result.examples.length ? ", …" : "";
  return (
    <span
      className="inline-flex w-fit items-center gap-1 rounded bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800"
      title={`Not recognised: ${result.examples.join(", ")}${more}`}
      data-testid="geo-badge"
    >
      {result.count.toLocaleString()} value{result.count === 1 ? "" : "s"} not recognised as {NOUNS[semantic]}
      {where}
    </span>
  );
}
