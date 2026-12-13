import { useDocumentStore } from "../document/store";
import type { Field } from "../document/types";
import { compileFormula } from "../query/formula";
import { parameterBindings } from "../query/parameters";
import { uniqueSlug } from "./infer";

export function addCalculatedField(sourceId: string, name: string, formula: string): Field {
  const doc = useDocumentStore.getState();
  const source = doc.report.dataSources.find((candidate) => candidate.id === sourceId);
  if (!source) throw new Error("Data source is unavailable");
  const displayName = name.trim();
  if (!displayName) throw new Error("Enter a field name");

  const id = uniqueSlug(displayName, new Set(source.fields.map((field) => field.id)));
  const compiled = compileFormula(formula, source.fields, {
    allowDisplayNames: true,
    parameters: parameterBindings(source),
  });
  const field: Field = {
    id,
    sourceName: "",
    name: displayName,
    formula: compiled.formula,
    type: compiled.type,
    role: compiled.type === "number" ? "metric" : "dimension",
    ...(compiled.type === "number" && !compiled.aggregated && { defaultAgg: "sum" }),
  };
  doc.replaceFields(sourceId, [...source.fields, field]);
  return field;
}
