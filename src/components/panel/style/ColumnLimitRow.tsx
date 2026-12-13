import { useDocumentStore } from "../../../document/store";
import type { DataWidget } from "../../../document/types";
import { Row, TextInput } from "../controls";

export function parseColumnLimit(text: string, max: number): number | undefined {
  const digits = text.replace(/\D/g, "").slice(0, 3);
  return digits === "" ? undefined : Math.min(max, Math.max(1, Number(digits)));
}

export function ColumnLimitRow({ widget, label, id, max, placeholder, disabled }: {
  widget: DataWidget;
  label: string;
  id: string;
  max: number;
  placeholder: number;
  disabled?: boolean;
}) {
  const updateWidget = useDocumentStore((s) => s.updateWidget);
  return (
    <Row label={label} htmlFor={id}>
      <TextInput
        id={id}
        inputMode="numeric"
        placeholder={String(placeholder)}
        className="w-[156px]"
        disabled={disabled}
        value={widget.query.columnLimit ?? ""}
        onChange={(e) => {
          const n = parseColumnLimit(e.target.value, max);
          updateWidget(
            widget.id,
            (w) => {
              if (n === undefined) delete w.query.columnLimit;
              else w.query.columnLimit = n;
            },
            "columnLimit",
          );
        }}
      />
    </Row>
  );
}
