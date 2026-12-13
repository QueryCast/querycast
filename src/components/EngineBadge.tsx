import { useDataStatus } from "../data/status";
import { useElapsed } from "../hooks/useElapsed";
import { Spinner } from "./ui/Spinner";

export function EngineBadge() {
  const engine = useDataStatus((s) => s.engine);
  const startedAt = useDataStatus((s) => s.engineStartedAt);
  const error = useDataStatus((s) => s.engineError);
  const elapsed = useElapsed(engine === "booting" ? startedAt : undefined);

  if (engine === "booting") {
    return (
      <span className="flex shrink-0 items-center gap-1.5 text-xs text-zinc-500" title={`Starting data engine… ${elapsed.toFixed(1)}s`}>
        <Spinner size={12} />
        <span className="hidden md:inline">Starting data engine… {elapsed.toFixed(1)}s</span>
      </span>
    );
  }
  if (engine === "error") {
    return (
      <span className="shrink-0 text-xs text-red-600" title={error}>
        <span className="hidden md:inline">Data engine failed to start</span>
        <span className="md:hidden">Engine error</span>
      </span>
    );
  }
  return null;
}
