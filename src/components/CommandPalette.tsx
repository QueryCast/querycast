import { useEffect, useEffectEvent, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useDocumentStore } from "../document/store";
import { isTypingTarget } from "../hooks/useWidgetShortcuts";
import { isShortcut, shortcutsFor } from "../ui/shortcuts";
import { useUiStore, type Mode } from "../ui/store";
import { useViewportStore } from "../ui/viewport";
import { addImageFile, IMAGE_ACCEPT } from "../widgets/imageFile";
import { ModalShell } from "./datasource/ModalShell";
import { paletteCommands, type PaletteActions } from "./paletteCommands";
import { IconButton } from "./ui/Button";
import { CommandDialog } from "./ui/CommandDialog";
import { Icon } from "./ui/Icon";
import { Kbd } from "./ui/Kbd";

type Open = "palette" | "shortcuts" | null;

const anotherDialogOpen = () => document.querySelector('[aria-modal="true"]') !== null;

/** Ctrl/⌘+K opens the command palette and ? the keyboard shortcuts, in edit and view mode. */
export function CommandPalette({ actions }: { actions: Omit<PaletteActions, "pickImage" | "showShortcuts"> }) {
  const [open, setOpen] = useState<Open>(null);
  const mode = useUiStore((s) => s.mode);
  const imageInput = useRef<HTMLInputElement>(null);

  // The closing dialog hands focus back first, so whatever opens next returns focus to the same place.
  const close = () => flushSync(() => setOpen(null));

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (isShortcut(e, "palette")) {
      if (!open && anotherDialogOpen()) return;
      e.preventDefault();
      close();
      if (open !== "palette") setOpen("palette");
    } else if (isShortcut(e, "shortcuts") && !open && !isTypingTarget(e.target) && !anotherDialogOpen()) {
      e.preventDefault();
      setOpen("shortcuts");
    }
  });
  useEffect(() => {
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const run = (command: () => void) => {
    close();
    command();
  };

  return (
    <>
      <input
        ref={imageInput}
        type="file"
        accept={IMAGE_ACCEPT}
        aria-label="Choose an image to add"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void addImageFile(file);
        }}
      />
      {open === "palette" && (
        <PaletteDialog
          actions={{ ...actions, pickImage: () => imageInput.current?.click(), showShortcuts: () => setOpen("shortcuts") }}
          onRun={run}
          onClose={close}
        />
      )}
      {open === "shortcuts" && <ShortcutSheet mode={mode} onClose={close} />}
    </>
  );
}

function PaletteDialog({ actions, onRun, onClose }: { actions: PaletteActions; onRun: (command: () => void) => void; onClose: () => void }) {
  const doc = useDocumentStore();
  const ui = useUiStore();
  const device = useViewportStore((s) => s.device);
  const commands = paletteCommands({ doc, ui, device, actions });
  return (
    <CommandDialog
      label="Command palette"
      placeholder={ui.mode === "edit" ? "Search commands, pages and widgets…" : "Search commands and pages…"}
      entries={commands}
      onRun={(id) => {
        const command = commands.find((c) => c.id === id);
        if (command) onRun(command.run);
      }}
      onClose={onClose}
    />
  );
}

function ShortcutSheet({ mode, onClose }: { mode: Mode; onClose: () => void }) {
  return (
    <ModalShell label="Keyboard shortcuts" onClose={onClose} className="max-w-2xl">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle py-2.5 pr-2.5 pl-5">
        <h2 className="text-[15px] font-semibold text-foreground">Keyboard shortcuts</h2>
        <IconButton label="Close" onClick={onClose}>
          <Icon name="x" size={14} />
        </IconButton>
      </div>
      <div className="grid min-h-0 gap-x-8 gap-y-5 overflow-y-auto px-5 pt-4 pb-5 sm:grid-cols-2">
        {shortcutsFor(mode).map(({ group, items }) => (
          <section key={group} aria-label={group}>
            <h3 className="mb-1 text-[11px] font-medium tracking-wide text-subtle-foreground uppercase">{group}</h3>
            <dl>
              {items.map((item) => (
                <div key={item.id} className="flex min-h-8 items-center justify-between gap-3 border-b border-border-subtle py-1 text-[13px] last:border-b-0">
                  <dt className="text-secondary-foreground">{item.label}</dt>
                  <dd className="flex shrink-0 flex-wrap justify-end gap-1">
                    {item.keys.map((k) => (
                      <Kbd key={k}>{k}</Kbd>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </ModalShell>
  );
}
