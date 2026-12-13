import type { HTMLAttributes, ReactNode } from "react";
import { useDocumentStore } from "../document/store";
import { useViewportStore } from "../ui/viewport";
import { PAGE_MAX_WIDTH } from "../widgets/responsive";

// Matches `.qc-page` in PageView so the header, filter bar and page tabs line up with the grid. The outer box mirrors
// the canvas's reserved scrollbar track (`--qc-gutter`, set by PageView) on both sides.
export function ReportColumn({ children, className = "", ...rest }: { children: ReactNode; className?: string } & HTMLAttributes<HTMLDivElement>) {
  const full = useDocumentStore((s) => s.report.layout?.width === "full");
  const narrow = useViewportStore((s) => s.breakpoint === "narrow");
  return (
    <div className="h-full w-full" style={{ paddingInline: "var(--qc-gutter, 0px)" }}>
      <div {...rest} className={`mx-auto flex h-full w-full items-center ${narrow ? "px-3" : "px-6"} ${className}`} style={{ maxWidth: full ? undefined : PAGE_MAX_WIDTH }}>
        {children}
      </div>
    </div>
  );
}
