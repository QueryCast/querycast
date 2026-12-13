import { useDocumentStore } from "../document/store";
import { IconButton } from "./ui/Button";
import { Icon } from "./ui/Icon";

const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform);
const mod = isMac ? "⌘" : "Ctrl+";

export function UndoRedoButtons() {
  const canUndo = useDocumentStore((s) => s.canUndo);
  const canRedo = useDocumentStore((s) => s.canRedo);
  const undo = useDocumentStore((s) => s.undo);
  const redo = useDocumentStore((s) => s.redo);
  return (
    <div className="hidden items-center gap-0.5 sm:flex">
      <IconButton label={`Undo (${mod}Z)`} onClick={undo} disabled={!canUndo}>
        <Icon name="undo" />
      </IconButton>
      <IconButton label={`Redo (${isMac ? "⇧⌘Z" : "Ctrl+Shift+Z"})`} onClick={redo} disabled={!canRedo}>
        <Icon name="redo" />
      </IconButton>
    </div>
  );
}
