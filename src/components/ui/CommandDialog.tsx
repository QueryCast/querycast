import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandItemText,
  CommandList,
  type CommandData,
} from "@ui-sdk/react/command";
import { isComposing } from "../../ui/shortcuts";
import { ModalShell } from "../datasource/ModalShell";
import { Icon, type IconName } from "./Icon";
import { Kbd } from "./Kbd";
import { Spinner } from "./Spinner";

export type CommandEntry = {
  id: string;
  label: string;
  group: string;
  icon?: IconName;
  keywords?: string[];
  /** Quiet text on the right, like the page a widget is on. */
  hint?: string;
  shortcut?: string;
  /** Why it can't run now, shown in place of the hint. */
  disabledReason?: string;
  busy?: boolean;
  run: () => void;
};

// Data commands, unlike composed ones, are ranked by how well they match as the user types.
function toData(entries: CommandEntry[]): CommandData {
  const groups = new Map<string, CommandEntry[]>();
  for (const e of entries) {
    const items = groups.get(e.group);
    if (items) items.push(e);
    else groups.set(e.group, [e]);
  }
  return [...groups].map(([label, items]) => ({
    type: "group" as const,
    label,
    items: items.map((e) => ({ value: e.id, label: e.label, keywords: e.keywords, disabled: e.disabledReason !== undefined })),
  }));
}

/** A command palette: a search over commands in a modal dialog. Esc closes it, whatever was typed; a command runs once it has closed. */
export function CommandDialog({ label, placeholder, entries, onClose }: { label: string; placeholder: string; entries: CommandEntry[]; onClose: () => void }) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  return (
    <ModalShell label={label} onClose={onClose} className="max-w-xl self-start sm:mt-[12vh]">
      <Command items={toData(entries)} onAction={(id) => {
          const entry = byId.get(id);
          onClose();
          entry?.run();
        }} className="flex h-[min(440px,calc(100dvh-1rem))] min-h-0 flex-col sm:h-[min(440px,76vh)]">
        <div className="flex shrink-0 items-center gap-2 border-b border-border-subtle px-3.5">
          <Icon name="search" size={15} className="shrink-0 text-subtle-foreground" />
          <CommandInput
            aria-label="Search commands"
            placeholder={placeholder}
            autoFocus
            onKeyDown={(e) => {
              if (e.key !== "Escape" || isComposing(e.nativeEvent)) return;
              // Skips the list's own Escape, which clears the search before it lets the dialog close.
              e.preventDefault();
              onClose();
            }}
            className="h-11 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-subtle-foreground"
          />
        </div>
        <CommandEmpty className="hidden px-3 py-8 text-center text-[13px] text-subtle-foreground data-[empty]:block">No matching commands</CommandEmpty>
        <CommandList aria-label="Commands" className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
          {(state) =>
            state.items.map((group) =>
              typeof group === "object" && "type" in group && group.type === "group" ? (
                <CommandGroup key={group.label} className="pb-1">
                  <CommandGroupLabel className="px-2 pt-2 pb-1 text-[11px] font-medium tracking-wide text-subtle-foreground uppercase">
                    {group.label}
                  </CommandGroupLabel>
                  {group.items.map((item) => {
                    const entry = typeof item === "string" ? undefined : byId.get(item.value);
                    return entry ? <CommandRow key={entry.id} entry={entry} /> : null;
                  })}
                </CommandGroup>
              ) : null,
            )
          }
        </CommandList>
      </Command>
    </ModalShell>
  );
}

function CommandRow({ entry }: { entry: CommandEntry }) {
  const disabled = entry.disabledReason !== undefined;
  const aside = entry.disabledReason ?? entry.hint;
  return (
    <CommandItem
      value={entry.id}
      label={entry.label}
      keywords={entry.keywords}
      disabled={disabled}
      className="flex h-8 cursor-default items-center gap-2.5 rounded-md px-2 text-[13px] text-secondary-foreground outline-none select-none data-[disabled]:text-disabled-foreground data-[highlighted]:bg-muted data-[highlighted]:text-foreground"
    >
      <span className="flex w-4 shrink-0 justify-center text-muted-foreground" aria-hidden="true">
        {entry.busy ? <Spinner size={12} /> : entry.icon ? <Icon name={entry.icon} size={14} /> : null}
      </span>
      <CommandItemText className="min-w-0 flex-1 truncate [&_mark]:bg-transparent [&_mark]:font-semibold [&_mark]:text-inherit" />
      {aside && <span className="min-w-0 max-w-[45%] shrink truncate text-xs text-subtle-foreground">{aside}</span>}
      {entry.shortcut && !disabled && <Kbd>{entry.shortcut}</Kbd>}
    </CommandItem>
  );
}
