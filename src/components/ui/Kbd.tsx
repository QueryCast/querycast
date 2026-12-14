import type { ReactNode } from "react";

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-5 shrink-0 items-center rounded border border-border bg-canvas px-1 font-sans text-[11px] whitespace-nowrap text-muted-foreground">
      {children}
    </kbd>
  );
}
