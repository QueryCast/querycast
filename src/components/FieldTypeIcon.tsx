import type { FieldRole, FieldSemantic, FieldType } from "../document/types";
import { TYPE_OPTION_LABELS } from "../document/fieldSemantics";
import { Icon, type IconName } from "./ui/Icon";

const SEMANTIC_ICONS: Record<FieldSemantic, IconName> = {
  currency: "currency",
  percent: "percent",
  latitude: "geo",
  longitude: "geo",
  country: "geo",
  region: "geo",
  city: "geo",
  latlong: "geo",
  url: "link",
  image: "image",
};

// Pass `semanticOf(field)` as `semantic`, so a semantic type that does not fit the field is ignored.
export function FieldTypeIcon({ type, role, semantic, size = 14 }: { type: FieldType; role: FieldRole; semantic?: FieldSemantic; size?: number }) {
  const tint = role === "metric" ? "text-emerald-600 bg-emerald-50" : "text-indigo-600 bg-indigo-50";
  return (
    <span
      className={`inline-flex size-5 shrink-0 items-center justify-center rounded ${tint}`}
      title={`${TYPE_OPTION_LABELS[semantic ?? type]} · ${role}`}
    >
      <Icon name={semantic ? SEMANTIC_ICONS[semantic] : type} size={size} />
    </span>
  );
}
