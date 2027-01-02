import { useEffect, useEffectEvent, useState, type FormEvent } from "react";
import { createAccessToken, loadAiConnections, removeAiConnection, type AiConnection, type AiConnections, type TokenDays } from "../app/aiConnections";
import { formatExactTime, formatRelativeTime } from "../app/formatTime";
import { googleConnectionDeps } from "../app/library";
import { copyTextToClipboard } from "../app/shareLinks";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { useNow } from "../hooks/useUntracked";
import { ModalShell } from "./datasource/ModalShell";
import { Segmented, TextInput } from "./panel/controls";
import { Button, IconButton } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Notice } from "./ui/Notice";
import { Spinner } from "./ui/Spinner";

type ActionKey = "load" | "create" | `remove:${string}`;

const DAYS: { value: `${TokenDays}`; label: string }[] = [
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "1 year" },
];

const deps = googleConnectionDeps();

/** Whether a tool that runs on the internet, not on this computer, can reach the address. */
function reachableFromOutside(address: string): boolean {
  try {
    const { protocol, hostname } = new URL(address);
    return protocol === "https:" && hostname !== "localhost" && !hostname.endsWith(".local");
  } catch {
    return false;
  }
}

function CopyField({ label, value }: { label: string; value: string }) {
  const copy = useAsyncAction({ successMs: 2000 });
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-medium text-secondary-foreground">{label}</span>
      <div className="flex items-center gap-2">
        <TextInput readOnly aria-label={label} value={value} className="font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
        <Button className="w-20 shrink-0" onClick={() => void copy.run(() => copyTextToClipboard(value), { successMessage: "Copied", formatError: () => "Failed" })}>
          <Icon name={copy.outcome?.kind === "success" ? "check" : "copy"} size={13} className="shrink-0" />
          {copy.outcome?.message ?? "Copy"}
        </Button>
      </div>
    </div>
  );
}

function ConnectionRow({ connection, busy, removing, onRemove }: { connection: AiConnection; busy: boolean; removing: boolean; onRemove: () => void }) {
  const { name, kind, createdAt, lastUsedAt, expiresAt } = connection;
  const now = useNow();
  const expired = expiresAt !== null && Date.parse(expiresAt) <= now;
  return (
    <li className="flex items-center gap-3 px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <span title={name} className="block truncate text-[13px] font-medium text-foreground">
          {name}
        </span>
        <span className="block text-xs text-muted-foreground">
          {kind === "token" ? "Access token" : "Signed in"}
          {" · "}
          {lastUsedAt ? <span title={formatExactTime(lastUsedAt)}>last used {formatRelativeTime(lastUsedAt, now)}</span> : <span title={formatExactTime(createdAt)}>not used yet</span>}
          {expiresAt && (
            <>
              {" · "}
              <span className={expired ? "text-destructive" : undefined}>
                {expired ? "expired" : "expires"} {new Date(expiresAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}
              </span>
            </>
          )}
        </span>
      </div>
      <Button variant="secondary-danger" className="shrink-0" aria-label={`Remove ${name}`} disabled={busy} aria-busy={removing || undefined} onClick={onRemove}>
        {removing && <Spinner size={12} className="shrink-0" />}
        {removing ? "Removing…" : "Remove"}
      </Button>
    </li>
  );
}

export function AiConnectionsDialog({ onClose }: { onClose: () => void }) {
  const [data, setData] = useState<AiConnections | null>(null);
  const [name, setName] = useState("");
  const [days, setDays] = useState<`${TokenDays}`>("90");
  const [token, setToken] = useState<{ id: string; value: string } | null>(null);
  const action = useAsyncAction<ActionKey>();

  const load = () => action.run(async () => setData(await loadAiConnections(deps)), { key: "load" });
  const loadOnOpen = useEffectEvent(load);
  useEffect(() => {
    void loadOnOpen();
  }, []);

  const create = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) {
      action.setOutcome({ kind: "error", message: "Give the token a name, such as the tool that will use it." });
      return;
    }
    void action.run(
      async () => {
        const created = await createAccessToken(deps, name.trim(), Number(days) as TokenDays);
        setData((now) => now && { ...now, connections: [created.connection, ...now.connections] });
        setToken({ id: created.connection.id, value: created.token });
        setName("");
      },
      { key: "create" },
    );
  };

  const remove = (connection: AiConnection) =>
    void action.run(
      async () => {
        await removeAiConnection(deps, connection.id);
        setData((now) => now && { ...now, connections: now.connections.filter((other) => other.id !== connection.id) });
        // The token shown below may be the one just removed.
        setToken((shown) => (shown?.id === connection.id ? null : shown));
      },
      { key: `remove:${connection.id}`, successMessage: `${connection.name} is disconnected.` },
    );

  const creating = action.isRunning("create");
  return (
    <ModalShell label="AI connections" className="max-w-xl" onClose={onClose}>
      <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3.5">
        <h2 className="text-sm font-semibold text-foreground">AI connections</h2>
        <IconButton label="Close AI connections" onClick={onClose}>
          <Icon name="x" size={16} />
        </IconButton>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4 text-[13px] leading-5 text-secondary-foreground">
        <p className="text-pretty">
          Let AI tools such as Claude, ChatGPT and Cursor build and edit reports for you. A tool can use every report you can edit, but can't share or delete
          one, or connect new data. What it reads is sent to the company that runs it.
        </p>

        {action.outcome && (
          <Notice
            tone={action.outcome.kind}
            size="md"
            action={
              data === null && action.outcome.kind === "error" ? (
                <Button className="shrink-0" onClick={() => void load()}>
                  Retry
                </Button>
              ) : undefined
            }
          >
            {action.outcome.message}
          </Notice>
        )}

        {data === null && action.isRunning("load") && (
          <div role="status" className="flex items-center gap-2 text-muted-foreground">
            <Spinner size={14} className="shrink-0" />
            Loading…
          </div>
        )}

        {data && (
          <>
            <section className="flex flex-col gap-2">
              <CopyField label="Address" value={data.address} />
              <p className="text-xs text-pretty text-muted-foreground">
                {data.signIn
                  ? "Add it to your AI tool as a connector or MCP server, then sign in here when the tool asks."
                  : "Tools can't sign in to this server, so each needs an access token as well as this address."}
                {!reachableFromOutside(data.address) && " Only tools on your computer or network can reach this address. Claude and ChatGPT on the web need a public https address."}
              </p>
            </section>

            <section aria-labelledby="ai-connected" className="flex flex-col gap-2">
              <h3 id="ai-connected" className="text-xs font-semibold text-foreground">
                Connected
              </h3>
              {data.connections.length === 0 ? (
                <p className="text-muted-foreground">Nothing is connected yet.</p>
              ) : (
                <ul className="divide-y divide-border-subtle rounded-lg border border-border">
                  {data.connections.map((connection) => (
                    <ConnectionRow
                      key={connection.id}
                      connection={connection}
                      busy={action.running}
                      removing={action.isRunning(`remove:${connection.id}`)}
                      onRemove={() => remove(connection)}
                    />
                  ))}
                </ul>
              )}
            </section>

            <section aria-labelledby="ai-token" className="flex flex-col gap-2.5 rounded-lg border border-border bg-canvas p-3.5">
              <div>
                <h3 id="ai-token" className="text-xs font-semibold text-foreground">
                  Access token
                </h3>
                <p className="text-xs text-pretty text-muted-foreground">For scripts, and tools that can't sign in. Anyone who has it can edit your reports, so treat it like a password.</p>
              </div>
              {token ? (
                <>
                  <Notice tone="warning">Copy it now. It isn't shown again.</Notice>
                  <CopyField label="Token" value={token.value} />
                  <CopyField label="Or connect Claude Code with it" value={`claude mcp add --transport http querycast ${data.address} --header "Authorization: Bearer ${token.value}"`} />
                  <Button className="self-start" onClick={() => setToken(null)}>
                    Done
                  </Button>
                </>
              ) : (
                <form onSubmit={create} className="flex flex-col gap-2.5 sm:flex-row sm:items-end">
                  <label className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="text-xs font-medium">Name</span>
                    <TextInput value={name} maxLength={60} placeholder="Claude Code" onChange={(event) => setName(event.currentTarget.value)} />
                  </label>
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-medium">Expires after</span>
                    <Segmented ariaLabel="Expires after" value={days} onChange={setDays} options={DAYS} />
                  </div>
                  <Button type="submit" variant="primary" className="shrink-0" disabled={action.running} aria-busy={creating || undefined}>
                    {creating && <Spinner size={12} className="shrink-0" />}
                    {creating ? "Creating…" : "Create token"}
                  </Button>
                </form>
              )}
            </section>
          </>
        )}
      </div>
    </ModalShell>
  );
}
