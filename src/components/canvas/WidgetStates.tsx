import type { WidgetType } from "../../document/types";
import { CHART_META, isChartType } from "../../widgets/meta";
import { Icon } from "../ui/Icon";

function Message({ icon, title, detail, action }: { icon: React.ReactNode; title: string; detail?: string; action?: React.ReactNode }) {
  return (
    <div className="flex h-full w-full overflow-y-auto [container-type:size]">
      <div className="m-auto flex min-w-0 flex-col items-center gap-1 px-1 text-center wrap-anywhere">
        <div className="mb-1 text-[var(--qc-muted)] opacity-60 [@container(height<9rem)]:hidden">{icon}</div>
        <div className="text-[13px] font-medium text-[var(--qc-text)]">{title}</div>
        {detail && (
          <div className="max-w-[32ch] text-xs text-[var(--qc-muted)]" title={detail}>
            {detail}
          </div>
        )}
        {action}
      </div>
    </div>
  );
}

export function EmptyState({ type, issue, onCreateLatLong }: { type: WidgetType; issue: string; onCreateLatLong?: () => void }) {
  const icon = isChartType(type) ? <Icon name={CHART_META[type].icon} size={22} /> : <Icon name="sliders" size={22} />;
  return (
    <Message
      icon={icon}
      title={issue}
      detail="Use the Data tab on the right to configure this widget."
      action={onCreateLatLong && <ActionButton onClick={onCreateLatLong}>Create Lat/long field</ActionButton>}
    />
  );
}

function ActionButton({ onClick, children }: { onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="qc-nodrag mt-1.5 rounded-md border border-[var(--qc-border)] px-2 py-1 text-xs font-medium text-[var(--qc-text)] hover:bg-black/5"
    >
      {children}
    </button>
  );
}

export function ErrorState({ message, onRetry, compact }: { message: string; onRetry?: () => void; compact?: boolean }) {
  if (compact) {
    return (
      <div
        role="alert"
        title={message}
        data-disabled
        className="qc-control-trigger gap-1.5 border-[color-mix(in_srgb,var(--qc-warning)_45%,var(--qc-border))] bg-[color-mix(in_srgb,var(--qc-warning)_8%,var(--qc-surface))] text-xs text-[var(--qc-text)]"
      >
        <Icon name="warning" size={14} className="shrink-0 text-[var(--qc-warning)]" />
        <span className="min-w-0 flex-1 truncate">{message}</span>
      </div>
    );
  }
  return (
    <Message
      icon={<Icon name="warning" size={22} />}
      title="This widget couldn't load"
      detail={message}
      action={onRetry && <ActionButton onClick={onRetry}>Try again</ActionButton>}
    />
  );
}

export function CrashState({ noun, editing, onRetry }: { noun: string; editing: boolean; onRetry: () => void }) {
  return (
    <Message
      icon={<Icon name="warning" size={22} />}
      title={`This ${noun} couldn't be drawn`}
      detail={editing ? "Check its settings in the panel, or undo your last change." : undefined}
      action={editing && <ActionButton onClick={onRetry}>Try again</ActionButton>}
    />
  );
}

export function UnavailableState() {
  return <Message icon={<Icon name="database" size={22} />} title="Data isn't loaded" detail="Re-attach the data file above the canvas to see this widget." />;
}

