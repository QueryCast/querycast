import { useDocumentStore } from "../document/store";
import { useUiStore } from "../ui/store";

export function ReportName() {
  const name = useDocumentStore((s) => s.report.name);
  const setReportName = useDocumentStore((s) => s.setReportName);
  const canManage = useUiStore((s) => s.canManage);
  if (!canManage) {
    return (
      <span
        title={`${name} (shared with you: only its owner can rename it)`}
        className="min-w-0 max-w-80 truncate px-1.5 text-[13px] font-medium text-zinc-900 sm:px-2"
        data-testid="report-name"
      >
        {name}
      </span>
    );
  }
  // The box is as wide as its text, up to a cap, so the save status sits right after the name. The invisible span holds
  // the width (input elements do not size to their content); the input fills the same grid cell.
  const box = "px-1.5 text-[13px] font-medium sm:px-2 border";
  return (
    <div className="inline-grid min-w-0 max-w-80 shrink">
      <span aria-hidden="true" className={`invisible col-start-1 row-start-1 h-7 overflow-hidden whitespace-pre border-transparent ${box}`}>
        {name || " "}
      </span>
      <input
        value={name}
        onChange={(e) => setReportName(e.target.value)}
        onBlur={() => {
          if (!name.trim()) setReportName("Untitled report");
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
        }}
        aria-label="Report name"
        spellCheck={false}
        size={1}
        className={`col-start-1 row-start-1 h-7 w-full min-w-0 truncate rounded-md border-transparent bg-transparent text-zinc-900 outline-none transition-colors hover:border-zinc-200 focus:border-indigo-400 focus:bg-white focus:ring-2 focus:ring-indigo-100 ${box}`}
      />
    </div>
  );
}
