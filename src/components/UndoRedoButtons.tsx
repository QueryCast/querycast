import { useDocumentStore } from "../document/store";
import { shortcutText } from "../ui/shortcuts";
import { IconButton } from "./ui/Button";
import { Icon } from "./ui/Icon";


export function UndoRedoButtons() {
  const canUndo = useDocumentStore((s) => s.canUndo);
  const canRedo = useDocumentStore((s) => s.canRedo);
  const undo = useDocumentStore((s) => s.undo);
  const redo = useDocumentStore((s) => s.redo);
  return (
    <div className="hidden items-center gap-0.5 sm:flex">
      <IconButton label={`Undo (${shortcutText("undo")})`} onClick={undo} disabled={!canUndo}>
        <Icon name="undo" />
      </IconButton>
      <IconButton label={`Redo (${shortcutText("redo")})`} onClick={redo} disabled={!canRedo}>
        <Icon name="redo" />
      </IconButton>
    </div>
  );
}
