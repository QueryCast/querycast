import { useId, type InputHTMLAttributes, type ReactNode } from "react";

export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-b border-zinc-100 px-3 py-3 last:border-b-0">
      <div className="mb-2 flex h-5 items-center justify-between">
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">{title}</h3>
        {action}
      </div>
      <div className="flex flex-col gap-2">{children}</div>
    </section>
  );
}

export function Row({ label, children, stacked, htmlFor }: { label: string; children: ReactNode; stacked?: boolean; htmlFor?: string }) {
  return (
    <div className={stacked ? "flex flex-col gap-1" : "flex min-h-7 items-center justify-between gap-3"}>
      <label htmlFor={htmlFor} className="shrink-0 text-[13px] text-zinc-600">
        {label}
      </label>
      <div className={stacked ? "min-w-0" : "flex min-w-0 flex-1 justify-end"}>{children}</div>
    </div>
  );
}

const SUB_OPTIONS_CLASS = [
  "-mt-1 flex flex-col gap-2 pl-5",
  "[&>*]:relative [&>*]:before:absolute [&>*]:before:-left-3.5 [&>*]:before:top-0 [&>*]:before:h-3.5 [&>*]:before:w-2.5",
  "[&>*]:before:rounded-bl-[5px] [&>*]:before:border-b-[1.5px] [&>*]:before:border-l-[1.5px] [&>*]:before:border-zinc-300 [&>*]:before:content-['']",
  "[&>*:not(:last-child)]:after:absolute [&>*:not(:last-child)]:after:-left-3.5 [&>*:not(:last-child)]:after:top-0 [&>*:not(:last-child)]:after:-bottom-2",
  "[&>*:not(:last-child)]:after:border-l-[1.5px] [&>*:not(:last-child)]:after:border-zinc-300 [&>*:not(:last-child)]:after:content-['']",
].join(" ");

// Render it only while the parent setting is on.
export function SubOptions({ label, children, note }: { label: string; children: ReactNode; note?: ReactNode }) {
  return (
    <>
      <div role="group" aria-label={label} className={SUB_OPTIONS_CLASS}>
        {children}
      </div>
      {note && <div className="-mt-1 pl-5">{note}</div>}
    </>
  );
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-[18px] w-8 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed ${checked ? "bg-indigo-600" : "bg-zinc-300 enabled:hover:bg-zinc-400"}`}
    >
      <span
        className={`absolute left-0.5 top-0.5 size-[14px] rounded-full bg-white shadow-sm transition-transform ${checked ? "translate-x-[14px]" : ""}`}
      />
    </button>
  );
}

export function ToggleRow({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <div className={`flex min-h-7 items-center justify-between gap-3 ${disabled ? "opacity-40" : ""}`}>
      <span className="text-[13px] text-zinc-600">{label}</span>
      <Switch checked={checked} onChange={onChange} label={label} disabled={disabled} />
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: ReactNode; title?: string; disabled?: boolean }[];
  ariaLabel: string;
}) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className="flex h-7 rounded-md bg-zinc-100 p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          disabled={o.disabled}
          title={o.title}
          onClick={() => onChange(o.value)}
          className={`flex min-w-0 flex-1 items-center justify-center gap-1 whitespace-nowrap rounded px-2 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-40 ${
            o.value === value ? "bg-primary-soft text-primary-strong shadow-sm" : "text-zinc-600 hover:text-zinc-800"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function TextInput({ className = "", ...props }: InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <input
      id={id}
      spellCheck={false}
      {...props}
      className={`h-7 w-full min-w-0 rounded-md border border-input bg-white px-2 text-[13px] text-zinc-800 outline-none transition-colors placeholder:text-zinc-400 hover:border-ghost-foreground focus:border-ring focus:ring-2 focus:ring-primary-soft ${className}`}
    />
  );
}

export function MiniButton({
  label,
  title,
  onClick,
  disabled,
  children,
  danger,
  compact = false,
  className = "",
}: {
  label: string;
  title?: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
  danger?: boolean;
  compact?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      title={title ?? label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`flex ${compact ? "size-5" : "size-6"} shrink-0 items-center justify-center rounded text-zinc-500 transition-colors hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-zinc-500 ${
        danger ? "hover:text-red-600" : "hover:text-zinc-700"
      } ${className}`}
    >
      {children}
    </button>
  );
}
