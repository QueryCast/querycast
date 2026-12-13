import { useDataStatus, type SourceStatus } from "../data/status";
import { LoadingCard } from "./LoadingCard";
import { IconButton } from "./ui/Button";
import { Icon } from "./ui/Icon";

export function PendingSource({ id, status }: { id: string; status: SourceStatus }) {
  const dismiss = useDataStatus((s) => s.removeSource);
  if (status.state === "loading") {
    return (
      <div className="mt-1">
        <LoadingCard status={status} compact />
      </div>
    );
  }
  return (
    <div className="mt-1 flex items-start gap-2 rounded-md bg-red-50 px-2 py-1.5 text-xs text-red-700">
      <Icon name="warning" size={14} className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium">{status.fileName ?? "File"} could not be loaded</div>
        <div className="mt-0.5 line-clamp-3 break-words text-[11px] text-red-600/90">{status.error}</div>
      </div>
      <IconButton label="Dismiss" tone="danger" size="xs" onClick={() => dismiss(id)}>
        <Icon name="x" size={12} />
      </IconButton>
    </div>
  );
}
