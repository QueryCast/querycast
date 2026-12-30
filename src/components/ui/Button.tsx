import type { ComponentProps } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";

const REPORT_HOVER = "hover:bg-[color-mix(in_srgb,var(--qc-text)_9%,transparent)]";
const REPORT_ACTIVE = "bg-[color-mix(in_srgb,var(--qc-text)_9%,transparent)] text-[var(--qc-text)]";

const SECONDARY =
  "border border-border bg-secondary text-secondary-foreground shadow-sm hover:border-border-strong hover:bg-secondary-hover disabled:text-subtle-foreground disabled:hover:bg-secondary";

export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-all duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] active:scale-[0.98] disabled:active:scale-100 motion-reduce:transition-none motion-reduce:transform-none",
  {
    variants: {
      variant: {
        primary: "bg-primary text-primary-foreground shadow-sm hover:bg-primary-hover active:bg-primary-pressed disabled:bg-primary-disabled",
        secondary: SECONDARY,
        ghost: "text-ghost-foreground hover:bg-muted hover:text-foreground disabled:text-disabled-foreground disabled:hover:bg-transparent",
        danger: "bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive-hover disabled:bg-destructive-disabled",
        "ghost-danger":
          "text-destructive hover:bg-destructive-subtle hover:text-destructive-strong disabled:text-destructive-disabled disabled:hover:bg-transparent",
        "secondary-danger": `${SECONDARY} hover:border-destructive-border hover:bg-destructive-subtle hover:text-destructive`,
        option: `${SECONDARY} aria-pressed:border-primary-border aria-pressed:bg-primary-soft aria-pressed:text-primary-strong`,
        // Report surfaces read the report theme (`--qc-*`), never the editor-chrome tokens.
        "report-ghost": `text-[var(--qc-muted)] hover:text-[var(--qc-text)] ${REPORT_HOVER} disabled:opacity-50 disabled:hover:bg-transparent`,
        "report-secondary": `border border-[var(--qc-border)] bg-[var(--qc-surface)] text-[var(--qc-text)] ${REPORT_HOVER} disabled:opacity-50`,
      },
      // Named height-text: the call sites' existing looks, kept until the styling review consolidates them.
      size: {
        sm: "h-6 px-1.5 text-[11px]",
        "sm-xs": "h-6 px-2 text-xs",
        "sm-toggle": "h-6 px-2 text-[13px] sm:px-2.5",
        md: "h-7 px-2.5 text-[13px]",
        "md-xs": "h-7 gap-1 px-2 text-xs",
        lg: "h-8 px-3 text-[13px]",
        "lg-xs": "h-8 px-3 text-xs",
        "lg-sm": "h-8 px-3 text-sm",
        xl: "h-9 px-4 text-sm font-semibold",
        "2xl": "h-11 gap-2.5 rounded-lg px-4 text-sm font-semibold",
        icon: "size-7 px-0",
        "lg-icon": "h-8 px-1.5",
      },
      active: { true: "", false: "" },
    },
    compoundVariants: [
      { variant: "ghost", active: true, className: "bg-muted text-foreground" },
      { variant: "secondary", active: true, className: "bg-muted hover:bg-muted" },
      { variant: "report-ghost", active: true, className: REPORT_ACTIVE },
    ],
    defaultVariants: { variant: "secondary", size: "md", active: false },
  },
);

// A native <button>: UI SDK's Button would hold presses while an onClick Promise runs and keep what it throws.
export function Button({
  variant,
  size,
  active,
  className,
  ...props
}: ComponentProps<"button"> & VariantProps<typeof buttonVariants>) {
  return <button type="button" {...props} className={cn(buttonVariants({ variant, size, active }), className)} />;
}

export const iconButtonVariants = cva("inline-flex items-center justify-center rounded-md transition-colors", {
  variants: {
    tone: {
      default: "text-muted-foreground hover:bg-muted hover:text-foreground disabled:text-disabled-foreground disabled:hover:bg-transparent",
      subtle: "text-subtle-foreground hover:bg-muted hover:text-foreground disabled:text-disabled-foreground disabled:hover:bg-transparent",
      destructive:
        "text-muted-foreground hover:bg-muted hover:text-destructive disabled:text-disabled-foreground disabled:hover:bg-transparent",
      // Dismiss buttons on a red notice.
      danger: "text-destructive-hover hover:bg-destructive-soft",
      // Toggles whose on state is the primary tint, like Lock.
      accent: "text-muted-foreground hover:bg-muted hover:text-foreground disabled:text-disabled-foreground disabled:hover:bg-transparent",
      report: `text-[var(--qc-muted)] hover:text-[var(--qc-text)] ${REPORT_HOVER} disabled:opacity-50 disabled:hover:bg-transparent`,
    },
    size: { xs: "size-5", sm: "size-6", md: "size-7", lg: "size-8" },
    active: { true: "", false: "" },
  },
  compoundVariants: [
    { tone: "default", active: true, className: "text-secondary-foreground" },
    { tone: "subtle", active: true, className: "bg-muted text-foreground" },
    { tone: "accent", active: true, className: "bg-primary-subtle text-primary hover:bg-primary-soft hover:text-primary-strong" },
    { tone: "report", active: true, className: REPORT_ACTIVE },
  ],
  defaultVariants: { tone: "default", size: "md", active: false },
});

export function IconButton({
  label,
  tone,
  size,
  active,
  className,
  ...props
}: ComponentProps<"button"> & VariantProps<typeof iconButtonVariants> & { label: string }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      {...props}
      className={cn(iconButtonVariants({ tone, size, active }), className)}
    />
  );
}

/** Joins adjacent buttons into one control, like a split button. */
export function ButtonGroup({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      role="group"
      {...props}
      className={cn(
        "flex [&>*:not(:first-child)]:rounded-l-none [&>*:not(:first-child)]:border-l-0 [&>*:not(:last-child)]:rounded-r-none",
        className,
      )}
    />
  );
}
