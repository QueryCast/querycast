import { useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { Field, Parameter } from "../../document/types";
import { useAnchorGeometry } from "../../hooks/useAnchorGeometry";
import { formulaFunctionNames, formulaParameterName, formulaReferenceName } from "../../query/formula";
import { formulaCompletionToken } from "../../query/formula/parser";

const MARGIN = 8;
const GAP = 4;

export function FormulaInput({ id, value, onChange, fields, parameters = [], className }: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  fields: readonly Field[];
  parameters?: readonly Parameter[];
  className: string;
}) {
  const [inputEl, setInputEl] = useState<HTMLTextAreaElement | null>(null);
  const nextSelection = useRef<number>(undefined);
  const listId = useId();
  const [caret, setCaret] = useState<number>();
  const [active, setActive] = useState(-1);
  const token = caret === undefined ? undefined : formulaCompletionToken(value, caret);
  const prefix = token?.prefix.toLowerCase() ?? "";
  const suggestions = token?.kind === "parameter"
    ? parameters.flatMap((param) => {
        if (![param.name, param.id].some((name) => name.toLowerCase().startsWith(prefix))) return [];
        const label = `[@${formulaParameterName(param, parameters).replaceAll("]", "]]")}]`;
        return [{ label, suffix: "" }];
      }).slice(0, 8)
    : token?.kind === "reference"
      ? fields.flatMap((field) => {
          if (![field.name, field.id].some((name) => name.toLowerCase().startsWith(prefix))) return [];
          const label = `[${formulaReferenceName(field, fields).replaceAll("]", "]]")}]`;
          return [{ label, suffix: "" }];
        }).slice(0, 8)
      : token
        ? formulaFunctionNames.filter((name) => name.toLowerCase().startsWith(prefix)).slice(0, 8)
            .map((label) => ({ label, suffix: /^\s*\(/.test(value.slice(token.end)) ? "" : "()" }))
        : [];
  const selected = suggestions[active];

  const geometry = useAnchorGeometry(suggestions.length > 0 ? inputEl : null);

  useLayoutEffect(() => {
    const position = nextSelection.current;
    if (position === undefined) return;
    nextSelection.current = undefined;
    inputEl?.setSelectionRange(position, position);
  });

  function insert(suggestion: { label: string; suffix: string }) {
    if (!token) return;
    const end = token.start + suggestion.label.length;
    nextSelection.current = end + (suggestion.suffix ? 1 : 0);
    onChange(value.slice(0, token.start) + suggestion.label + suggestion.suffix + value.slice(token.end));
    setCaret(undefined);
    setActive(-1);
  }

  let listStyle: CSSProperties | undefined;
  if (geometry) {
    const { rect: r, viewportWidth, viewportHeight } = geometry;
    const maxW = Math.max(0, viewportWidth - MARGIN * 2);
    const w = Math.min(r.width, maxW);
    const left = Math.max(MARGIN, Math.min(r.left, viewportWidth - w - MARGIN));
    const below = Math.max(0, viewportHeight - r.bottom - GAP - MARGIN);
    const above = Math.max(0, r.top - GAP - MARGIN);
    const flip = below < 160 && above > below;
    listStyle = flip
      ? { position: "fixed", left, width: w, bottom: Math.max(MARGIN, viewportHeight - r.top + GAP), maxHeight: Math.min(240, above) }
      : { position: "fixed", left, width: w, top: Math.max(MARGIN, r.bottom + GAP), maxHeight: Math.min(240, below) };
  }

  return (
    <div className="relative">
      <textarea
        id={id}
        ref={setInputEl}
        required
        className={className}
        rows={4}
        value={value}
        placeholder="[Price] * [Quantity]"
        aria-autocomplete="list"
        aria-controls={suggestions.length ? listId : undefined}
        aria-activedescendant={selected ? `${listId}-${active}` : undefined}
        onChange={(event) => {
          onChange(event.currentTarget.value);
          setCaret(event.currentTarget.selectionStart);
          setActive(-1);
        }}
        onSelect={(event) => {
          const { selectionStart, selectionEnd } = event.currentTarget;
          const nextCaret = selectionStart === selectionEnd ? selectionStart : undefined;
          if (nextCaret !== caret) {
            setCaret(nextCaret);
            setActive(-1);
          }
        }}
        onBlur={() => { setCaret(undefined); setActive(-1); }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || !suggestions.length) return;
          if (event.key === "Escape") {
            event.stopPropagation();
            setCaret(undefined);
            setActive(-1);
          } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setActive(event.key === "ArrowDown"
              ? (active + 1) % suggestions.length
              : (active <= 0 ? suggestions.length - 1 : active - 1));
          } else if ((event.key === "Enter" || event.key === "Tab") && selected) {
            event.preventDefault();
            insert(selected);
          }
        }}
      />
      {suggestions.length > 0 && listStyle && createPortal(
        <ul
          id={listId}
          role="listbox"
          aria-label="Formula suggestions"
          style={listStyle}
          className="z-50 overflow-y-auto rounded-md border border-zinc-200 bg-white py-1 font-mono text-sm shadow-lg"
        >
          {suggestions.map((suggestion, i) => (
            <li
              key={suggestion.label}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className="cursor-pointer truncate px-2 py-1 hover:bg-indigo-50 aria-selected:bg-indigo-100"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => insert(suggestion)}
            >
              {suggestion.label}
            </li>
          ))}
        </ul>,
        document.body,
      )}
    </div>
  );
}
