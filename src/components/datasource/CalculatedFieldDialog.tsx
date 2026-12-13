import { useId, useState } from "react";
import { addCalculatedField } from "../../data/calculatedFields";
import { useDocumentStore } from "../../document/store";
import type { Field } from "../../document/types";
import { Button } from "../ui/Button";
import { FormulaInput } from "./FormulaInput";
import { ModalShell } from "./ModalShell";

const inputClass = "w-full rounded-md border border-zinc-200 bg-white px-2 py-1.5 text-sm text-zinc-900 focus:border-indigo-400";

export function CalculatedFieldDialog({ sourceId, onClose, onCreated }: { sourceId: string; onClose: () => void; onCreated?: (field: Field) => void }) {
  const fields = useDocumentStore((state) => state.report.dataSources.find((source) => source.id === sourceId)?.fields);
  const parameters = useDocumentStore((state) => state.report.dataSources.find((source) => source.id === sourceId)?.parameters);
  const formulaId = useId();
  const [name, setName] = useState("");
  const [formula, setFormula] = useState("");
  const [error, setError] = useState("");

  return (
    <ModalShell onClose={onClose} label="New calculated field" className="max-w-lg">
      <form
        className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4"
        onSubmit={(event) => {
          event.preventDefault();
          try {
            const field = addCalculatedField(sourceId, name, formula);
            onClose();
            if (onCreated) onCreated(field);
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          }
        }}
      >
        <h2 className="text-sm font-semibold">New calculated field</h2>
        <label className="block space-y-1 text-sm">
          <span>Field name</span>
          <input autoFocus required className={inputClass} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <div className="space-y-1 text-sm">
          <label htmlFor={formulaId}>Formula</label>
          <FormulaInput
            id={formulaId}
            className={`${inputClass} font-mono`}
            value={formula}
            onChange={setFormula}
            fields={fields ?? []}
            parameters={parameters ?? []}
          />
        </div>
        {error && <p role="alert" className="break-words text-sm text-red-700">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button className="whitespace-nowrap" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" className="whitespace-nowrap">Add field</Button>
        </div>
      </form>
    </ModalShell>
  );
}
