import { useDocumentStore } from "../document/store";
import { shortcutText } from "../ui/shortcuts";
import { useUiStore } from "../ui/store";
import { IconButton } from "./ui/Button";
import { Icon } from "./ui/Icon";


export function PanelToggle({ side }: { side: "right" }) {
  const hasSource = useDocumentStore((s) => s.report.dataSources.length > 0);
  const open = useUiStore((s) => (s.windowNarrow ? s.inspectorOverlay : s.inspectorOpen));
  const toggle = useUiStore((s) => s.toggleInspector);
  if (!hasSource) return null;
  return (
    <IconButton
      label={`${open ? "Hide" : "Show"} properties panel (${shortcutText("inspector")})`}
      aria-pressed={open}
      data-panel-toggle={side}
      onClick={toggle}
      active={open}
      className="shrink-0"
    >
      <Icon name="panelRight" size={16} />
    </IconButton>
  );
}
