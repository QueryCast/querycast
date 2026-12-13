import type { ReactNode } from "react";
import { Icon } from "./Icon";

export type NoticeTone = "error" | "warning" | "success" | "info";

const TONES: Record<NoticeTone, { box: string; icon: string; name: "warning" | "check" | "clock" }> = {
  error: { box: "border-red-200 bg-red-50 text-red-700", icon: "", name: "warning" },
  warning: { box: "border-amber-200 bg-amber-50 text-amber-800", icon: "text-amber-600", name: "warning" },
  success: { box: "border-emerald-200 bg-emerald-50 text-emerald-700", icon: "", name: "check" },
  info: { box: "border-info/20 bg-info-subtle text-info", icon: "", name: "clock" },
};

// Errors and warnings are announced as alerts, confirmations and notes as polite status updates (`role` overrides).
export function Notice({
  tone,
  children,
  action,
  icon,
  role,
  size = "sm",
  className = "",
  ...rest
}: {
  tone: NoticeTone;
  children: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  role?: "alert" | "status" | "none";
  size?: "sm" | "md";
  className?: string;
  "data-testid"?: string;
}) {
  const style = TONES[tone];
  const announced = role ?? (tone === "error" || tone === "warning" ? "alert" : "status");
  return (
    <div
      role={announced === "none" ? undefined : announced}
      {...(announced === "status" && { "aria-live": "polite" as const })}
      data-testid={rest["data-testid"]}
      className={`flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-md border px-2.5 ${size === "md" ? "py-2" : "py-1.5 text-xs"} ${style.box} ${className}`}
    >
      {icon ?? <Icon name={style.name} size={size === "md" ? 14 : 12} className={`shrink-0 ${style.icon}`} />}
      <span className="min-w-0 flex-1 break-words">{children}</span>
      {action}
    </div>
  );
}
