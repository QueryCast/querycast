/** What every live source shares. Imported by the server too: no browser-only code. */
import { SEMANTIC_TYPE } from "../document/fieldSemantics";
import type { Field } from "../document/types";
import { isCalculatedField } from "../query/formula";

export type SkippedColumn = { name: string; type: string };

/** A table a saved connection can read. `catalog`: only on a database that has them. */
export type LiveRelation = { catalog?: string; schema: string; name: string; kind: "table" | "view" };

export const liveRelationPath = ({ catalog, schema, name }: Omit<LiveRelation, "kind">) => [catalog, schema, name].filter((part) => part !== undefined).join(".");

/** 0 = Live (no cache). */
export const LIVE_FRESHNESS_CHOICES = [0, 900, 3600, 14_400, 43_200, 86_400] as const;
export type LiveFreshnessChoice = (typeof LIVE_FRESHNESS_CHOICES)[number];

export const DEFAULT_LIVE_FRESHNESS_SECONDS: LiveFreshnessChoice = 900;

export const isLiveFreshnessChoice = (value: unknown): value is LiveFreshnessChoice =>
  (LIVE_FRESHNESS_CHOICES as readonly unknown[]).includes(value);

export const LIVE_FRESHNESS_OPTIONS: readonly { seconds: LiveFreshnessChoice; label: string }[] = [
  { seconds: 0, label: "Live (no cache)" },
  { seconds: 900, label: "15 minutes" },
  { seconds: 3600, label: "1 hour" },
  { seconds: 14_400, label: "4 hours" },
  { seconds: 43_200, label: "12 hours" },
  { seconds: 86_400, label: "24 hours" },
];

export type MergeLiveFieldsResult = {
  fields: Field[];
  added: number;
  removed: number;
  updated: number;
};

/** Keeps the author's edits to existing fields and every calculated field. */
export function mergeLiveFields(
  existing: readonly Field[],
  synced: readonly Field[],
): MergeLiveFieldsResult {
  const existingPhysical = new Map<string, Field>();
  const calculated: Field[] = [];
  for (const field of existing) {
    if (isCalculatedField(field)) calculated.push(field);
    else existingPhysical.set(field.id, field);
  }

  const syncedIds = new Set<string>();
  const mergedPhysical: Field[] = [];
  let added = 0;
  let updated = 0;

  for (const next of synced) {
    syncedIds.add(next.id);
    const prev = existingPhysical.get(next.id);
    if (!prev) {
      mergedPhysical.push(next);
      added++;
      continue;
    }

    const typeChanged = prev.type !== next.type;
    const nativeChanged = prev.nativeType !== next.nativeType;
    if (typeChanged || nativeChanged) updated++;

    const merged: Field = {
      id: next.id,
      sourceName: next.sourceName,
      name: prev.name,
      type: next.type,
      role: typeChanged ? next.role : prev.role,
      ...(next.nativeType !== undefined && { nativeType: next.nativeType }),
      ...(prev.description !== undefined
        ? { description: prev.description }
        : next.description !== undefined
          ? { description: next.description }
          : {}),
      ...(prev.numberFormat !== undefined && next.type === "number" && { numberFormat: prev.numberFormat }),
      ...(prev.currency !== undefined && next.type === "number" && { currency: prev.currency }),
      ...(prev.semantic !== undefined && SEMANTIC_TYPE[prev.semantic] === next.type && { semantic: prev.semantic }),
      ...(next.type === "number"
        ? { defaultAgg: prev.defaultAgg ?? next.defaultAgg ?? "sum" }
        : prev.defaultAgg !== undefined && !typeChanged
          ? { defaultAgg: prev.defaultAgg }
          : {}),
    };
    mergedPhysical.push(merged);
  }

  let removed = 0;
  for (const id of existingPhysical.keys()) {
    if (!syncedIds.has(id)) removed++;
  }

  return {
    fields: [...mergedPhysical, ...calculated],
    added,
    removed,
    updated,
  };
}
