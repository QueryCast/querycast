import type { CSSProperties } from "react";
import { SUPPRESSION_LABELS, type ComparisonSuppression } from "../../query/comparisonSpec";

export function SuppressionNote({
  suppression,
  color,
  fontSize,
  testId,
  style,
}: {
  suppression: ComparisonSuppression;
  color: string;
  fontSize: number;
  testId: string;
  style?: CSSProperties;
}) {
  const icon = Math.round(fontSize * 1.05);
  return (
    <>
      <span className="sr-only">{suppression.message}</span>
      <div
        data-testid={testId}
        title={suppression.message}
        aria-hidden="true"
        style={{
          display: "flex",
          alignItems: "center",
          gap: Math.max(4, Math.round(fontSize * 0.35)),
          maxWidth: "100%",
          fontSize,
          lineHeight: 1.3,
          color,
          cursor: "help",
          whiteSpace: "nowrap",
          ...style,
        }}
      >
        <svg width={icon} height={icon} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} style={{ flexShrink: 0, opacity: 0.8 }} aria-hidden>
          <circle cx="8" cy="8" r="6.25" />
          <path d="M8 7.25v3.75M8 5v.01" strokeLinecap="round" />
        </svg>
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{SUPPRESSION_LABELS[suppression.reason]}</span>
      </div>
    </>
  );
}
