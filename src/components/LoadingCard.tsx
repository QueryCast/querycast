import type { LoadPhaseLabel, SourceStatus } from "../data/status";
import { useElapsed } from "../hooks/useElapsed";
import { Spinner } from "./ui/Spinner";

const PHASES: Record<LoadPhaseLabel, string> = {
  uploading: "Uploading",
  waiting: "Waiting for the server",
  reading: "Reading file",
  inferring: "Detecting field types",
  building: "Building typed table",
};

export function LoadingCard({ status, compact = false }: { status: SourceStatus; compact?: boolean }) {
  const elapsed = useElapsed(status.startedAt);
  const phase = `${PHASES[status.phase ?? "reading"]}${status.progress ? ` ${Math.round(status.progress * 100)}%` : ""}`;
  if (compact) {
    return (
      <div className="flex items-center gap-2 rounded-md bg-zinc-50 px-2 py-1.5 text-xs text-zinc-600">
        <Spinner size={13} className="text-indigo-600" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-zinc-800">{status.fileName}</div>
          <div className="text-[11px] text-zinc-500">
            {phase}… {elapsed.toFixed(1)}s
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center gap-3 text-center">
      <Spinner size={28} className="text-indigo-600" />
      <div>
        <div className="text-sm font-medium text-zinc-900">{status.fileName}</div>
        <div className="mt-0.5 text-zinc-500">
          {phase}… <span className="tabular-nums">{elapsed.toFixed(1)}s</span>
        </div>
      </div>
    </div>
  );
}
