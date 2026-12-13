import type { Theme } from "../../document/types";
import { withAlpha } from "./color";

type EmptyStateProps = {
  width: number;
  height: number;
  theme: Theme;
  message?: string;
};

export function EmptyState({
  width,
  height,
  theme,
  message = "No data",
}: EmptyStateProps) {
  return (
    <div
      style={{
        width: Math.max(0, width),
        height: Math.max(0, height),
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontFamily: theme.fontFamily,
        fontSize: 12,
        color: theme.mutedText,
        userSelect: "none",
      }}
    >
      <span
        style={{
          padding: "4px 10px",
          borderRadius: 6,
          backgroundColor: withAlpha(theme.mutedText, 0.08),
        }}
      >
        {message}
      </span>
    </div>
  );
}
