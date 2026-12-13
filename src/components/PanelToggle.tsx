import { useDocumentStore } from "../document/store";
import { useUiStore } from "../ui/store";
import { IconButton } from "./ui/Button";
import { Icon } from "./ui/Icon";

const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform);
export const INSPECTOR_SHORTCUT = isMac ? "⌘." : "Ctrl+.";

export function PanelToggle({ side }: { side: "right" }) {
  const hasSource = useDocumentStore((s) => s.report.dataSources.length > 0);
  const open = useUiStore((s) => (s.windowNarrow ? s.inspectorOverlay : s.inspectorOpen));
  const toggle = useUiStore((s) => s.toggleInspector);
  if (!hasSource) return null;
  return (
    <IconButton
      label={`${open ? "Hide" : "Show"} properties panel (${INSPECTOR_SHORTCUT})`}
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
