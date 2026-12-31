import { useEffect, useEffectEvent, useState, type FormEvent, type ReactNode } from "react";
import { googleConnectionDeps } from "../app/library";
import {
  deletePostgresConnection,
  listPostgresConnections,
  listPostgresTables,
  savePostgresConnection,
  type PostgresConnection,
  type PostgresConnectionRequest,
  type PostgresRelation,
} from "../app/postgresConnections";
import { addPostgresSource, rebindPostgresSource } from "../data/actions";
import { DEFAULT_POSTGRES_SSL_MODE, POSTGRES_SSL_MODE_LABELS, POSTGRES_SSL_MODES, type PostgresSslMode } from "../data/postgres";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { ModalShell } from "./datasource/ModalShell";
import { Button, IconButton } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Notice } from "./ui/Notice";
import { Select } from "./ui/Select";
import { Spinner } from "./ui/Spinner";

type Step =
  | { kind: "loading" }
  | { kind: "connections" }
  | { kind: "form"; editing: PostgresConnection | null }
  | { kind: "tables"; connection: PostgresConnection; tables: PostgresRelation[] };

const SSL_OPTIONS = POSTGRES_SSL_MODES.map((mode) => ({ value: mode, label: POSTGRES_SSL_MODE_LABELS[mode] }));
const INPUT =
  "h-8 w-full rounded-md border border-zinc-200 px-2.5 text-xs text-zinc-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 disabled:bg-zinc-50 disabled:text-zinc-400";

const deps = googleConnectionDeps;

/** `rebind`: connect an existing source's table again, on a connection of the caller's own. */
export function PostgresConnectDialog({ onClose, rebind }: { onClose: () => void; rebind?: { dataSourceId: string; schema: string; table: string } }) {
  const [step, setStep] = useState<Step>({ kind: "loading" });
  const [connections, setConnections] = useState<PostgresConnection[]>([]);
  const [privateNetworks, setPrivateNetworks] = useState<"allow" | "deny">("allow");
  const load = useAsyncAction({ successMs: 0 });
  const open = useAsyncAction<string>({ successMs: 0 });
  const remove = useAsyncAction({ successMs: 0 });

  const loadConnections = () =>
    load.run(async () => {
      const res = await listPostgresConnections(deps());
      if (!res.ok) throw new Error(res.error);
      setConnections(res.connections);
      setPrivateNetworks(res.privateNetworks);
      setStep(res.connections.length > 0 ? { kind: "connections" } : { kind: "form", editing: null });
    });
  const loadOnOpen = useEffectEvent(loadConnections);
  useEffect(() => {
    void loadOnOpen();
  }, []);

  const openConnection = (connection: PostgresConnection) =>
    void open.run(
      async () => {
        const res = await listPostgresTables(deps(), connection.id);
        if (!res.ok) throw new Error(res.error);
        setStep({ kind: "tables", connection, tables: res.tables });
      },
      { key: connection.id, exclusive: true },
    );

  const removeConnection = (connection: PostgresConnection) =>
    void remove.run(async () => {
      const res = await deletePostgresConnection(deps(), connection.id);
      if (!res.ok) throw new Error(res.error);
      const rest = connections.filter((c) => c.id !== connection.id);
      setConnections(rest);
      if (rest.length === 0) setStep({ kind: "form", editing: null });
    });

  const busy = open.running || remove.running;
  const title = rebind ? "Connect PostgreSQL table again" : "Connect PostgreSQL table";
  const loadError = load.outcome?.kind === "error" ? load.outcome.message : null;

  return (
    <ModalShell label={title} className="max-w-lg" onClose={onClose}>
      <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-5 py-3.5">
        <div className="flex items-center gap-2">
          <Icon name="server" size={16} className="text-indigo-600" />
          <h2 className="text-sm font-semibold text-zinc-900">{title}</h2>
        </div>
        <IconButton label="Close PostgreSQL dialog" onClick={onClose}>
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
        <ConnectionForm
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
          tables={rebind ? step.tables.filter((t) => t.schema === rebind.schema && t.name === rebind.table) : step.tables}
          emptyText={
            rebind
              ? `This connection can't read ${rebind.schema}.${rebind.table}. Grant its user SELECT on it, or pick another connection.`
              : "This user can't read any tables or views. Grant it SELECT on the tables you want to chart, then try again."
          }
          initial={rebind ? `${rebind.schema}.${rebind.table}` : null}
          onBack={() => setStep({ kind: "connections" })}
          onCancel={onClose}
          onPick={async (relation) => {
            if (rebind) await rebindPostgresSource(rebind.dataSourceId, step.connection.id, relation);
            else await addPostgresSource(step.connection.id, relation);
            onClose();
          }}
        />
      )}
    </ModalShell>
  );
}

function ConnectionForm({
  editing,
  privateNetworks,
  onBack,
  onCancel,
  onSaved,
}: {
  editing: PostgresConnection | null;
  privateNetworks: "allow" | "deny";
  onBack: (() => void) | null;
  onCancel: () => void;
  onSaved: (connection: PostgresConnection, tables: PostgresRelation[]) => void;
}) {
  const [useUrl, setUseUrl] = useState(false);
  const [url, setUrl] = useState("");
  const [host, setHost] = useState(editing?.host ?? "");
  const [port, setPort] = useState(String(editing?.port ?? 5432));
  const [database, setDatabase] = useState(editing?.database ?? "");
  const [user, setUser] = useState(editing?.user ?? "");
  const [password, setPassword] = useState("");
  const [sslmode, setSslmode] = useState<PostgresSslMode>(editing?.sslmode ?? DEFAULT_POSTGRES_SSL_MODE);
  const save = useAsyncAction({ successMs: 0 });

  const request: PostgresConnectionRequest = useUrl ? { url } : { host, port: Number(port), database, user, password, sslmode };
  const ready = useUrl ? Boolean(url.trim()) : Boolean(host.trim() && database.trim() && user.trim());

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready || save.running) return;
    void save.run(async () => {
      const res = await savePostgresConnection(googleConnectionDeps(), request, editing?.id);
      if (!res.ok) throw new Error(res.error);
      onSaved(res.connection, res.tables);
    });
  };

  const field = (id: string, label: string, input: ReactNode) => (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-[11px] font-medium text-zinc-600">
        {label}
      </label>
      {input}
    </div>
  );

  return (
    <form onSubmit={submit} className="flex flex-col">
      <div className="flex flex-col gap-3.5 px-5 py-4 text-[13px] leading-5 text-zinc-600">
        <Notice tone="info" size="md" data-testid="postgres-owner-notice">
          <span className="font-semibold text-zinc-900">Every viewer sees what this database user can read.</span> Use a user that can
          only read the tables you want to chart. QueryCast only runs read-only queries, and keeps the password encrypted on the server.
        </Notice>

        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-zinc-800">{editing ? `Edit ${editing.label}` : "New connection"}</span>
          <button
            type="button"
            disabled={save.running}
            onClick={() => setUseUrl((v) => !v)}
            className="text-xs font-medium text-indigo-600 hover:text-indigo-700 disabled:opacity-50"
          >
            {useUrl ? "Enter details separately" : "Paste a connection URL"}
          </button>
        </div>

        {useUrl ? (
          field(
            "pg-url",
            "Connection URL",
            <input
              id="pg-url"
              autoFocus
              disabled={save.running}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="postgres://user:password@host:5432/database"
              autoComplete="off"
              spellCheck={false}
              className={`${INPUT} font-mono`}
            />,
          )
        ) : (
          <>
            <div className="grid grid-cols-[1fr_6rem] gap-2">
              {field(
                "pg-host",
                "Host",
                <input id="pg-host" autoFocus disabled={save.running} value={host} onChange={(e) => setHost(e.target.value)} placeholder="db.example.com" autoComplete="off" spellCheck={false} className={INPUT} />,
              )}
              {field(
                "pg-port",
                "Port",
                <input id="pg-port" disabled={save.running} value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" className={`${INPUT} tabular-nums`} />,
              )}
            </div>
            {field(
              "pg-database",
              "Database",
              <input id="pg-database" disabled={save.running} value={database} onChange={(e) => setDatabase(e.target.value)} placeholder="analytics" autoComplete="off" spellCheck={false} className={INPUT} />,
            )}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {field(
                "pg-user",
                "User",
                <input id="pg-user" disabled={save.running} value={user} onChange={(e) => setUser(e.target.value)} placeholder="report_reader" autoComplete="off" spellCheck={false} className={INPUT} />,
              )}
              {field(
                "pg-password",
                "Password",
                <input
                  id="pg-password"
                  type="password"
                  disabled={save.running}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={editing ? "Unchanged" : ""}
                  autoComplete="new-password"
                  className={INPUT}
                />,
              )}
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-medium text-zinc-600">SSL</span>
              <Select ariaLabel="SSL" value={sslmode} options={SSL_OPTIONS} disabled={save.running} onChange={setSslmode} className="w-44" />
            </div>
          </>
        )}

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
  connection: PostgresConnection;
  tables: PostgresRelation[];
  emptyText: string;
  initial: string | null;
  onBack: () => void;
  onCancel: () => void;
  onPick: (relation: PostgresRelation) => Promise<void>;
}) {
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<string | null>(initial && tables.some((t) => `${t.schema}.${t.name}` === initial) ? initial : null);
  const add = useAsyncAction({ successMs: 0 });
  const needle = search.trim().toLowerCase();
  const shown = needle ? tables.filter((t) => `${t.schema}.${t.name}`.toLowerCase().includes(needle)) : tables;
  const relation = tables.find((t) => `${t.schema}.${t.name}` === picked) ?? null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!relation || add.running) return;
    void add.run(() => onPick(relation));
  };

  return (
    <form onSubmit={submit} className="flex flex-col">
      <div className="flex flex-col gap-3 px-5 py-4 text-[13px] text-zinc-600">
        <p className="truncate text-xs text-zinc-500">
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
              className={INPUT}
            />
            <div role="radiogroup" aria-label="Table or view" className="max-h-64 overflow-y-auto rounded-lg border border-zinc-200">
              {shown.length === 0 && <p className="px-3 py-3 text-xs text-zinc-400">No tables match.</p>}
              {shown.map((t) => {
                const value = `${t.schema}.${t.name}`;
                const checked = value === picked;
                return (
                  <label
                    key={value}
                    className={`flex cursor-pointer items-center gap-2 border-b border-zinc-100 px-3 py-1.5 last:border-b-0 ${checked ? "bg-indigo-50" : "hover:bg-zinc-50"}`}
                  >
                    <input type="radio" name="pg-table" value={value} checked={checked} onChange={() => setPicked(value)} className="accent-indigo-600" />
                    <Icon name={t.kind === "view" ? "layers" : "table"} size={13} className="shrink-0 text-zinc-400" />
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">
                      <span className="text-zinc-400">{t.schema}.</span>
                      <span className="text-zinc-800">{t.name}</span>
                    </span>
                    {t.kind === "view" && <span className="shrink-0 text-[10px] uppercase tracking-wide text-zinc-400">View</span>}
                  </label>
                );
              })}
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
