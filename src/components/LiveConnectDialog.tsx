import { useEffect, useEffectEvent, useState, type ComponentType, type FormEvent, type ReactNode } from "react";
import { googleConnectionDeps } from "../app/library";
import {
  deleteConnection,
  listConnections,
  listConnectionTables,
  saveConnection,
  type ConnectionSource,
  type SavedConnection,
} from "../app/liveConnections";
import { addConnectedSource, rebindConnectedSource } from "../data/actions";
import { liveRelationPath, type LiveRelation } from "../data/liveSources";
import type { LiveTableRef } from "../document/types";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { ModalShell } from "./datasource/ModalShell";
import { Button, IconButton } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Notice } from "./ui/Notice";
import { Spinner } from "./ui/Spinner";

type Step<Details> =
  | { kind: "loading" }
  | { kind: "connections" }
  | { kind: "form"; editing: SavedConnection<Details> | null }
  | { kind: "tables"; connection: SavedConnection<Details>; tables: LiveRelation[] };

export const CONNECTION_INPUT =
  "h-8 w-full rounded-md border border-zinc-200 px-2.5 text-xs text-zinc-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 disabled:bg-zinc-50 disabled:text-zinc-400";

/** A metastore can hold thousands of tables; past this many, searching finds the rest. */
const SHOWN_TABLES = 500;

const deps = googleConnectionDeps;

/** What one database's dialog has of its own. */
export type ConnectionUi<Details> = ConnectionSource<Details> & {
  name: string;
  Form: ComponentType<ConnectionFormProps<Details>>;
};

/** Adds a table on a saved connection. `rebind`: connect an existing source's table again, on one of the caller's own. */
export function LiveConnectDialog<Details>({
  ui,
  onClose,
  rebind,
}: {
  ui: ConnectionUi<Details>;
  onClose: () => void;
  rebind?: { dataSourceId: string; table: LiveTableRef };
}) {
  const [step, setStep] = useState<Step<Details>>({ kind: "loading" });
  const [connections, setConnections] = useState<SavedConnection<Details>[]>([]);
  const [privateNetworks, setPrivateNetworks] = useState<"allow" | "deny">("allow");
  const load = useAsyncAction({ successMs: 0 });
  const open = useAsyncAction<string>({ successMs: 0 });
  const remove = useAsyncAction({ successMs: 0 });

  const loadConnections = () =>
    load.run(async () => {
      const res = await listConnections(deps(), ui);
      if (!res.ok) throw new Error(res.error);
      setConnections(res.connections);
      setPrivateNetworks(res.privateNetworks);
      setStep(res.connections.length > 0 ? { kind: "connections" } : { kind: "form", editing: null });
    });
  const loadOnOpen = useEffectEvent(loadConnections);
  useEffect(() => {
    void loadOnOpen();
  }, []);

  const openConnection = (connection: SavedConnection<Details>) =>
    void open.run(
      async () => {
        const res = await listConnectionTables(deps(), ui.kind, connection.id);
        if (!res.ok) throw new Error(res.error);
        setStep({ kind: "tables", connection, tables: res.tables });
      },
      { key: connection.id, exclusive: true },
    );

  const removeConnection = (connection: SavedConnection<Details>) =>
    void remove.run(async () => {
      const res = await deleteConnection(deps(), ui.kind, connection.id);
      if (!res.ok) throw new Error(res.error);
      const rest = connections.filter((c) => c.id !== connection.id);
      setConnections(rest);
      if (rest.length === 0) setStep({ kind: "form", editing: null });
    });

  const busy = open.running || remove.running;
  const title = rebind ? `Connect ${ui.name} table again` : `Connect ${ui.name} table`;
  const rebindPath = rebind && liveRelationPath({ ...rebind.table, name: rebind.table.table });
  const loadError = load.outcome?.kind === "error" ? load.outcome.message : null;

  return (
    <ModalShell label={title} className="max-w-lg" onClose={onClose}>
      <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-5 py-3.5">
        <div className="flex items-center gap-2">
          <Icon name="server" size={16} className="text-indigo-600" />
          <h2 className="text-sm font-semibold text-zinc-900">{title}</h2>
        </div>
        <IconButton label={`Close ${ui.name} dialog`} onClick={onClose}>
          <Icon name="x" size={16} />
        </IconButton>
      </div>

      {step.kind === "loading" && (
        <div className="px-5 py-4">
          {loadError ? (
            <Notice
              tone="error"
              size="md"
              action={
                <Button type="button" variant="secondary" disabled={load.running} aria-busy={load.running || undefined} onClick={() => void loadConnections()}>
                  {load.running ? <Spinner size={12} className="shrink-0" /> : null}
                  {load.running ? "Retrying…" : "Retry"}
                </Button>
              }
            >
              {loadError}
            </Notice>
          ) : (
            <div aria-busy="true" className="flex h-12 items-center gap-2 rounded-lg border border-zinc-200 px-3 text-[13px] text-zinc-500">
              <Spinner size={14} className="shrink-0 text-indigo-600" /> Loading your connections…
            </div>
          )}
        </div>
      )}

      {step.kind === "connections" && (
        <>
          <div className="flex flex-col gap-3 px-5 py-4 text-[13px] text-zinc-600">
            <p className="text-xs text-zinc-500">Pick a saved connection, or add a new one.</p>
            <ul className="flex flex-col divide-y divide-zinc-100 rounded-lg border border-zinc-200" aria-label="Saved connections">
              {connections.map((connection) => (
                <li key={connection.id} className="flex items-center gap-2 px-3 py-2">
                  <Icon name="server" size={14} className="shrink-0 text-zinc-400" />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => openConnection(connection)}
                    className="min-w-0 flex-1 truncate text-left font-mono text-xs text-zinc-800 hover:text-indigo-700 disabled:opacity-60"
                    title={`Open ${connection.label}`}
                  >
                    {connection.label}
                  </button>
                  {open.isRunning(connection.id) ? (
                    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-zinc-500">
                      <Spinner size={11} className="text-indigo-600" /> Connecting…
                    </span>
                  ) : (
                    <>
                      <IconButton label={`Edit ${connection.label}`} size="sm" disabled={busy} onClick={() => setStep({ kind: "form", editing: connection })}>
                        <Icon name="edit" size={14} />
                      </IconButton>
                      <IconButton label={`Remove ${connection.label}`} size="sm" tone="destructive" disabled={busy} onClick={() => removeConnection(connection)}>
                        <Icon name="trash" size={14} />
                      </IconButton>
                    </>
                  )}
                </li>
              ))}
            </ul>
            {connections.length > 0 && (
              <p className="text-[11px] text-zinc-500">Removing a connection disconnects every table added with it, in every report.</p>
            )}
            {(open.outcome?.kind === "error" || remove.outcome?.kind === "error") && (
              <Notice tone="error" size="md">
                {open.outcome?.message ?? remove.outcome?.message}
              </Notice>
            )}
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-zinc-100 bg-zinc-50 px-5 py-3">
            <Button type="button" variant="secondary" size="lg" disabled={busy} onClick={() => setStep({ kind: "form", editing: null })}>
              <Icon name="plus" size={14} className="shrink-0" /> New connection
            </Button>
            <Button type="button" variant="secondary" size="lg" onClick={onClose}>
              Cancel
            </Button>
          </div>
        </>
      )}

      {step.kind === "form" && (
        <ui.Form
          key={step.editing?.id ?? "new"}
          editing={step.editing}
          privateNetworks={privateNetworks}
          onBack={connections.length > 0 ? () => setStep({ kind: "connections" }) : null}
          onCancel={onClose}
          onSaved={(connection, tables) => {
            setConnections((current) => [...current.filter((c) => c.id !== connection.id), connection]);
            setStep({ kind: "tables", connection, tables });
          }}
        />
      )}

      {step.kind === "tables" && (
        <TablePicker
          connection={step.connection}
          // Connecting again keeps the source's table: its charts are built on its columns.
          tables={rebind ? step.tables.filter((t) => t.catalog === rebind.table.catalog && t.schema === rebind.table.schema && t.name === rebind.table.table) : step.tables}
          emptyText={
            rebind
              ? `This connection can't read ${rebindPath}. Grant its user SELECT on it, or pick another connection.`
              : "This user can't read any tables or views. Grant it SELECT on the tables you want to chart, then try again."
          }
          initial={rebindPath ?? null}
          onBack={() => setStep({ kind: "connections" })}
          onCancel={onClose}
          onPick={async (relation) => {
            if (rebind) await rebindConnectedSource(rebind.dataSourceId, ui.kind, step.connection.id, relation);
            else await addConnectedSource(ui.kind, step.connection.id, relation);
            onClose();
          }}
        />
      )}
    </ModalShell>
  );
}

export type ConnectionFormProps<Details> = {
  editing: SavedConnection<Details> | null;
  privateNetworks: "allow" | "deny";
  onBack: (() => void) | null;
  onCancel: () => void;
  onSaved: (connection: SavedConnection<Details>, tables: LiveRelation[]) => void;
};

/** The frame every database's form shares: it saves `request`, and its own fields are `children`. */
export function ConnectionForm<Details>({
  source,
  request,
  ready,
  notice,
  modeSwitch,
  children,
  editing,
  privateNetworks,
  onBack,
  onCancel,
  onSaved,
}: ConnectionFormProps<Details> & {
  source: ConnectionSource<Details>;
  request: object;
  ready: boolean;
  notice: ReactNode;
  /** Another way to enter the details, beside the heading. */
  modeSwitch?: (saving: boolean) => ReactNode;
  children: (saving: boolean) => ReactNode;
}) {
  const save = useAsyncAction({ successMs: 0 });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready || save.running) return;
    void save.run(async () => {
      const res = await saveConnection(deps(), source, request, editing?.id);
      if (!res.ok) throw new Error(res.error);
      onSaved(res.connection, res.tables);
    });
  };

  return (
    <form onSubmit={submit} className="flex flex-col">
      <div className="flex flex-col gap-3.5 px-5 py-4 text-[13px] leading-5 text-zinc-600">
        {notice}

        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-zinc-800">{editing ? `Edit ${editing.label}` : "New connection"}</span>
          {modeSwitch?.(save.running)}
        </div>

        {children(save.running)}

        {privateNetworks === "deny" && (
          <p className="text-[11px] text-zinc-500">This server only connects to databases on public addresses.</p>
        )}
        {save.outcome?.kind === "error" && (
          <Notice tone="error" size="md">
            {save.outcome.message}
          </Notice>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-zinc-100 bg-zinc-50 px-5 py-3">
        <div>
          {onBack && (
            <Button type="button" variant="ghost" size="lg" disabled={save.running} onClick={onBack}>
              <Icon name="chevron" size={12} className="shrink-0 rotate-180" /> Back
            </Button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="secondary" size="lg" disabled={save.running} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="lg" className="whitespace-nowrap" disabled={!ready || save.running} aria-busy={save.running || undefined}>
            {save.running ? (
              <>
                <Spinner size={12} className="shrink-0" /> Connecting…
              </>
            ) : editing ? (
              "Save and connect"
            ) : (
              "Connect"
            )}
          </Button>
        </div>
      </div>
    </form>
  );
}

function TablePicker({
  connection,
  tables,
  emptyText,
  initial,
  onBack,
  onCancel,
  onPick,
}: {
  connection: { label: string };
  tables: LiveRelation[];
  emptyText: string;
  initial: string | null;
  onBack: () => void;
  onCancel: () => void;
  onPick: (relation: LiveRelation) => Promise<void>;
}) {
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<string | null>(initial && tables.some((t) => liveRelationPath(t) === initial) ? initial : null);
  const add = useAsyncAction({ successMs: 0 });
  const needle = search.trim().toLowerCase();
  const matching = needle ? tables.filter((t) => liveRelationPath(t).toLowerCase().includes(needle)) : tables;
  const shown = matching.slice(0, SHOWN_TABLES);
  const relation = tables.find((t) => liveRelationPath(t) === picked) ?? null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!relation || add.running) return;
    void add.run(() => onPick(relation));
  };

  return (
    <form onSubmit={submit} className="flex flex-col">
      <div className="flex flex-col gap-3 px-5 py-4 text-[13px] text-zinc-600">
        <p className="break-words text-xs text-zinc-500">
          Tables and views <span className="font-mono text-zinc-700">{connection.label}</span> can read
        </p>
        {tables.length === 0 ? (
          <Notice tone="warning" size="md">
            {emptyText}
          </Notice>
        ) : (
          <>
            <input
              autoFocus
              type="search"
              aria-label="Search tables"
              placeholder="Search tables"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className={CONNECTION_INPUT}
            />
            <div role="radiogroup" aria-label="Table or view" className="max-h-64 overflow-y-auto rounded-lg border border-zinc-200">
              {shown.length === 0 && <p className="px-3 py-3 text-xs text-zinc-400">No tables match.</p>}
              {shown.map((t) => {
                const value = liveRelationPath(t);
                const checked = value === picked;
                return (
                  <label
                    key={value}
                    className={`flex cursor-pointer items-center gap-2 border-b border-zinc-100 px-3 py-1.5 last:border-b-0 ${checked ? "bg-indigo-50" : "hover:bg-zinc-50"}`}
                  >
                    <input type="radio" name="live-table" value={value} checked={checked} onChange={() => setPicked(value)} className="accent-indigo-600" />
                    <Icon name={t.kind === "view" ? "layers" : "table"} size={13} className="shrink-0 text-zinc-400" />
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">
                      <span className="text-zinc-400">{value.slice(0, value.length - t.name.length)}</span>
                      <span className="text-zinc-800">{t.name}</span>
                    </span>
                    {t.kind === "view" && <span className="shrink-0 text-[10px] uppercase tracking-wide text-zinc-400">View</span>}
                  </label>
                );
              })}
              {matching.length > shown.length && (
                <p className="px-3 py-2 text-xs text-zinc-500">
                  Showing {shown.length} of {matching.length.toLocaleString("en-US")} tables. Search to find the others.
                </p>
              )}
            </div>
          </>
        )}
        {add.outcome?.kind === "error" && (
          <Notice tone="error" size="md">
            {add.outcome.message}
          </Notice>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-zinc-100 bg-zinc-50 px-5 py-3">
        <Button type="button" variant="ghost" size="lg" disabled={add.running} onClick={onBack}>
          <Icon name="chevron" size={12} className="shrink-0 rotate-180" /> Connections
        </Button>
        <div className="flex items-center gap-2">
          <Button type="button" variant="secondary" size="lg" disabled={add.running} onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="lg" className="whitespace-nowrap" disabled={!relation || add.running} aria-busy={add.running || undefined}>
            {add.running ? (
              <>
                <Spinner size={12} className="shrink-0" /> Adding…
              </>
            ) : (
              "Add table"
            )}
          </Button>
        </div>
      </div>
    </form>
  );
}

export function ConnectionField({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-[11px] font-medium text-zinc-600">
        {label}
      </label>
      {children}
    </div>
  );
}
