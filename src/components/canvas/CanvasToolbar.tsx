import { useDocumentStore } from "../../document/store";
import { shortcutText } from "../../ui/shortcuts";
import { useUiStore } from "../../ui/store";
import { useViewportStore, type Device } from "../../ui/viewport";
import { Segmented } from "../panel/controls";
import { DataMenu } from "../DataMenu";
import { Kbd } from "../ui/Kbd";
import { AddChartMenu } from "./AddChartMenu";

export function CanvasToolbar() {
  const hasSource = useDocumentStore((s) => s.report.dataSources.length > 0);
  const selected = useUiStore((s) => s.selectedWidgetIds.length > 0);
  const device = useViewportStore((s) => s.device);
  const setDevice = useViewportStore((s) => s.setDevice);
  const locked = useViewportStore((s) => s.breakpoint !== "wide");
  const notice = device === "desktop"
    ? "Showing the responsive preview because layout editing needs a wider window"
    : "Previewing the responsive layout. Switch to Desktop to edit the layout";
  return (
    <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-zinc-200 bg-white px-3 sm:gap-3">
      <div className="flex shrink-0 items-center gap-2 sm:gap-3">
        <div className="flex items-center gap-2">
          <DataMenu />
          <AddChartMenu hasSource={hasSource} />
        </div>
        <div className="w-[196px]">
          <Segmented<Device>
            ariaLabel="Preview width"
            value={device}
            onChange={setDevice}
            options={[
              { value: "desktop", label: "Desktop", title: "Edit at full width" },
              { value: "tablet", label: "Tablet", title: "Preview at 768 px (layout editing is off)" },
              { value: "mobile", label: "Mobile", title: "Preview at 390 px (layout editing is off)" },
            ]}
          />
        </div>
      </div>
      {locked && (
        <p role="status" data-testid="layout-locked" title={notice} className="flex shrink-0 items-center gap-1.5 text-xs text-zinc-500">
          <span className="grid size-4 place-items-center rounded-full border border-current font-semibold" aria-hidden="true">i</span>
          <span className="sr-only">{notice}</span>
          <span className="hidden whitespace-nowrap min-[801px]:inline" aria-hidden="true">
            {device === "desktop" ? "Preview only: widen the window to edit layout" : "Preview only: switch to Desktop to edit"}
          </span>
        </p>
      )}
      {!locked && (
        <div className="hidden shrink-0 items-center gap-3 text-xs text-zinc-500 lg:flex">
          {selected ? (
            <>
              <Hint k={shortcutText("delete")} label="delete" />
              <Hint k={shortcutText("duplicate")} label="duplicate" />
              <Hint k={shortcutText("nudge")} label="nudge" />
              <Hint k="⇧ click" label="select several" />
            </>
          ) : (
            <>
              <span>Click a widget to edit it</span>
              <Hint k={shortcutText("palette")} label="commands" />
              <Hint k={shortcutText("shortcuts")} label="shortcuts" />
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Hint({ k, label }: { k: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <Kbd>{k}</Kbd>
      {label}
    </span>
  );
}
