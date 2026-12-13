import type { ReactNode } from "react";
import type { ComparisonStatus } from "../../query/comparisonSpec";
import type { Theme } from "../../document/types";
import { SuppressionNote } from "./SuppressionNote";

type Props = {
  status: ComparisonStatus | undefined;
  requested: boolean;
  theme: Theme;
  width: number;
  height: number;
  children: ReactNode;
};

export function ComparisonNote({ status, requested, theme, width, height, children }: Props) {
  const suppression = requested && status?.state === "suppressed" ? status : null;
  if (!suppression) return <>{children}</>;
  return (
    <div style={{ position: "relative", width, height }}>
      {children}
      <SuppressionNote
        suppression={suppression}
        color={theme.mutedText}
        fontSize={11}
        testId="chart-comparison-note"
        style={{ position: "absolute", top: 2, right: 8, maxWidth: "55%" }}
      />
    </div>
  );
}
