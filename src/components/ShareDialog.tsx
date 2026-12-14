import { useEffect, useEffectEvent, useState, type FormEvent } from "react";
import { formatExactTime } from "../app/formatTime";
import {
  copyTextToClipboard,
  createShareLink,
  embedCode,
  embedUrlOf,
  expiryInputToIso,
  listShareLinks,
  removeShareMember,
  resetShareLink,
  revokeShareLink,
  setShareLinkEmbed,
  shareUrlOf,
  todayDateInputValue,
  type ShareLinkMember,
  type ShareLinkRole,
  type ShareLinkSummary,
} from "../app/shareLinks";
import { useDocumentStore } from "../document/store";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { buildUrlWithPresets } from "../query/urlPresets";
import { useUiStore } from "../ui/store";
import { ModalShell } from "./datasource/ModalShell";
import { Segmented, Switch } from "./panel/controls";
import { Button, IconButton } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Spinner } from "./ui/Spinner";

type ShareActionKey =
  | "load"
  | "create"
  | `copy:${string}`
  | `copy-filters:${string}`
  | `reset:${string}`
  | `revoke:${string}`
  | `remove:${string}`
  | `embed:${string}`
  | `copy-embed:${string}`;

function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

const withMembers = (link: ShareLinkSummary): ShareLinkSummary => (link.role === "edit" ? { ...link, members: link.members ?? [] } : link);

// Edit links need sign-in: the person who opens one joins with their own account.
export function ShareDialog({
  reportId,
  reportName,
  editLinks = false,
  onClose,
}: {
  reportId: string;
  reportName: string;
  editLinks?: boolean;
  onClose: () => void;
}) {
  const [links, setLinks] = useState<ShareLinkSummary[]>([]);
  const [maxLinks, setMaxLinks] = useState(20);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [role, setRole] = useState<ShareLinkRole>("view");
  const [expiresDate, setExpiresDate] = useState("");
  const [copiedTarget, setCopiedTarget] = useState<{ id: string; what: "link" | "filtered" | "embed" } | null>(null);
  const [freshLinkId, setFreshLinkId] = useState<string | null>(null);
  const [embedOrigins, setEmbedOrigins] = useState<string[]>([]);
  const [embedOpenId, setEmbedOpenId] = useState<string | null>(null);
  const action = useAsyncAction<ShareActionKey>();

  const runAction = action.run;
  const loadLinks = () =>
    runAction(
      async () => {
        try {
          const data = await listShareLinks(reportId);
          setLoadError(null);
          setLinks(data.links);
          setMaxLinks(data.maxLinks);
          setEmbedOrigins(data.embedOrigins);
          setLoaded(true);
        } catch (err) {
          setLoadError(err instanceof Error && err.message ? err.message : "Could not load share links.");
          throw err;
        }
      },
      { key: "load" },
    );

  const loadLinksOnOpen = useEffectEvent(loadLinks);

  useEffect(() => {
    void loadLinksOnOpen();
  }, [reportId]);

  useEffect(() => {
    if (!copiedTarget) return;
    const timer = window.setTimeout(() => setCopiedTarget(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedTarget]);

  const handleCreate = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = label.trim();
    if (!trimmed) {
      action.setOutcome({ kind: "error", message: "Enter a label for the share link." });
      return;
    }
    const expiresAt = expiryInputToIso(expiresDate);
    void action.run(
      async () => {
        const created = await createShareLink(reportId, { label: trimmed, role, expiresAt });
        setLinks((prev) => [withMembers(created.link), ...prev]);
        setLabel("");
        setExpiresDate("");
        setFreshLinkId(created.link.id);
        return created;
      },
      {
        key: "create",
        successMessage: role === "edit" ? "Edit link created" : "View link created",
      },
    );
  };

  const handleCopy = (link: ShareLinkSummary, withFilters: boolean) => {
    const base = shareUrlOf(link);
    if (!base) return;
    const url = withFilters
      ? buildUrlWithPresets(base, useDocumentStore.getState().report, useUiStore.getState().filters)
      : base;
    void action.run(
      async () => {
        await copyTextToClipboard(url);
        setCopiedTarget({ id: link.id, what: withFilters ? "filtered" : "link" });
      },
      {
        key: withFilters ? `copy-filters:${link.id}` : `copy:${link.id}`,
        successMessage: "Link copied",
        formatError: (err) => `Could not copy link: ${err instanceof Error ? err.message : String(err)}`,
      },
    );
  };

  const handleReset = (link: ShareLinkSummary) => {
    void action.run(
      async () => {
        const updated = await resetShareLink(reportId, link.id);
        setLinks((prev) => prev.map((item) => (item.id === link.id ? withMembers({ ...updated.link, members: [] }) : item)));
        setFreshLinkId(updated.link.id);
        setCopiedTarget(null);
      },
      {
        key: `reset:${link.id}`,
        successMessage:
          link.role === "edit" && link.members?.length
            ? "Link reset. The previous URL no longer works, and the people who joined through it can no longer edit."
            : "Link reset. The previous URL no longer works.",
      },
    );
  };

  const handleRevoke = (link: ShareLinkSummary) => {
    void action.run(
      async () => {
        await revokeShareLink(reportId, link.id);
        setLinks((prev) => prev.filter((item) => item.id !== link.id));
        if (freshLinkId === link.id) setFreshLinkId(null);
        if (copiedTarget?.id === link.id) setCopiedTarget(null);
      },
      {
        key: `revoke:${link.id}`,
        successMessage: link.role === "edit" && link.members?.length ? "Link revoked. The people who joined through it can no longer edit." : "Link revoked",
      },
    );
  };

  const handleSetEmbed = (link: ShareLinkSummary, embed: boolean) => {
    void action.run(
      async () => {
        const updated = await setShareLinkEmbed(reportId, link.id, embed);
        setLinks((prev) => prev.map((item) => (item.id === link.id ? { ...item, embed: updated.embed } : item)));
      },
      { key: `embed:${link.id}`, successMessage: embed ? "Embedding turned on" : "Embedding turned off" },
    );
  };

  const handleCopyEmbed = (link: ShareLinkSummary, code: string) => {
    void action.run(
      async () => {
        await copyTextToClipboard(code);
        setCopiedTarget({ id: link.id, what: "embed" });
      },
      {
        key: `copy-embed:${link.id}`,
        successMessage: "Embed code copied",
        formatError: (err) => `Could not copy embed code: ${err instanceof Error ? err.message : String(err)}`,
      },
    );
  };

  const handleRemove = (link: ShareLinkSummary, member: ShareLinkMember) => {
    void action.run(
      async () => {
        await removeShareMember(reportId, member.userId);
        setLinks((prev) =>
          prev.map((item) => (item.id === link.id ? { ...item, members: (item.members ?? []).filter((m) => m.userId !== member.userId) } : item)),
        );
      },
      {
        key: `remove:${member.userId}`,
        successMessage: `Removed ${member.email}. They can no longer open this report.`,
      },
    );
  };

  const loading = action.isRunning("load");
  const creating = action.isRunning("create");
  const minDate = todayDateInputValue();

  return (
    <ModalShell label={`Share ${reportName}`} className="max-w-2xl" onClose={onClose}>
      <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-5 py-3.5">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-zinc-900">Share report</h2>
          <p className="truncate text-xs text-zinc-500">{reportName}</p>
        </div>
        <IconButton label="Close share dialog" onClick={onClose}>
          <Icon name="x" size={16} />
        </IconButton>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-[13px] text-amber-950">
          <Icon name="warning" size={16} className="mt-0.5 shrink-0 text-amber-700" />
          <p className="min-w-0 leading-snug">
            Anyone with a view link can see and download what this report shows, including every row of its tables.
          </p>
        </div>

        <form onSubmit={handleCreate} className="flex flex-col gap-3 rounded-lg border border-zinc-200 bg-zinc-50/70 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold uppercase tracking-wide text-zinc-600">New {editLinks ? "share" : "view"} link</span>
            {loaded && (
              <span className="text-xs tabular-nums text-zinc-500">
                {links.length} of {maxLinks}
              </span>
            )}
          </div>
          {editLinks && (
            <div className="flex flex-col gap-1.5">
              <span id="share-link-role" className="text-xs font-medium text-zinc-700">
                People with the link can
              </span>
              <div className="w-full sm:w-56">
                <Segmented<ShareLinkRole>
                  ariaLabel="Link role"
                  value={role}
                  onChange={(next) => !creating && setRole(next)}
                  options={[
                    { value: "view", label: "View", title: "Opens the report read-only, without signing in" },
                    { value: "edit", label: "Edit", title: "Asks people to sign in, then opens the report's editor" },
                  ]}
                />
              </div>
              <p className="text-xs leading-snug text-muted-foreground">
                {role === "edit"
                  ? "Opening it asks people to sign in. They can edit and upload data, but not rename, delete or share the report."
                  : "Opens the report read-only, with no sign-in."}
              </p>
            </div>
          )}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_auto]">
            <div className="flex flex-col gap-1">
              <label htmlFor="share-link-label" className="text-xs font-medium text-zinc-700">
                Label
              </label>
              <input
                id="share-link-label"
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. Board pack, Client review"
                maxLength={120}
                required
                disabled={creating}
                className="h-8 rounded-md border border-input bg-white px-2.5 text-[13px] text-zinc-900 outline-none transition-colors placeholder:text-zinc-400 focus:border-ring focus:ring-2 focus:ring-primary-soft disabled:bg-zinc-100"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="share-link-expiry" className="text-xs font-medium text-zinc-700">
                Expires (optional)
              </label>
              <input
                id="share-link-expiry"
                type="date"
                value={expiresDate}
                min={minDate}
                onChange={(e) => setExpiresDate(e.target.value)}
                disabled={creating}
                className="h-8 rounded-md border border-input bg-white px-2.5 text-[13px] text-zinc-900 outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-primary-soft disabled:bg-zinc-100"
              />
            </div>
          </div>
          <div className="flex items-center justify-end">
            <Button type="submit" variant="primary" disabled={action.running} aria-busy={creating || undefined}>
              {creating ? (
                <>
                  <Spinner size={12} className="shrink-0" /> Creating…
                </>
              ) : (
                <>
                  <Icon name="plus" size={14} className="shrink-0" /> Create {role === "edit" ? "edit" : "view"} link
                </>
              )}
            </Button>
          </div>
        </form>

        {action.outcome && (
          <div
            role={action.outcome.kind === "error" ? "alert" : "status"}
            aria-live="polite"
            className={`flex items-start gap-2 rounded-md border px-3 py-2 text-[13px] ${
              action.outcome.kind === "error"
                ? "border-red-200 bg-red-50 text-red-800"
                : "border-emerald-200 bg-emerald-50 text-emerald-900"
            }`}
          >
            <Icon
              name={action.outcome.kind === "error" ? "warning" : "check"}
              size={15}
              className={`mt-0.5 shrink-0 ${action.outcome.kind === "error" ? "text-red-600" : "text-emerald-600"}`}
            />
            <span className="min-w-0 flex-1 break-words">{action.outcome.message}</span>
            <IconButton label="Dismiss message" className="size-5 shrink-0" onClick={action.clearOutcome}>
              <Icon name="x" size={12} />
            </IconButton>
          </div>
        )}

        <div className="flex flex-col gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Active links</h3>
          {loading && !loaded ? (
            <div className="flex items-center justify-center gap-2 rounded-lg border border-zinc-200 py-8 text-[13px] text-zinc-500">
              <Spinner size={14} className="text-indigo-600" /> Loading links…
            </div>
          ) : loadError && !loaded ? (
            <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-3.5 py-3 text-[13px] text-red-800">
              <span>{loadError}</span>
              <Button
                variant="secondary"
                onClick={() => {
                  setLoadError(null);
                  void loadLinks();
                }}
                disabled={action.running}
              >
                Try again
              </Button>
            </div>
          ) : links.length === 0 ? (
            <div className="rounded-lg border border-dashed border-zinc-200 px-4 py-6 text-center text-[13px] text-zinc-500">
              No share links yet. Create a {editLinks ? "link" : "view link"} above to share this report.
            </div>
          ) : (
            <ul className="divide-y divide-zinc-100 overflow-hidden rounded-lg border border-zinc-200 bg-white">
              {links.map((link) => {
                const fullUrl = shareUrlOf(link);
                const copying = action.isRunning(`copy:${link.id}`);
                const copyingFiltered = action.isRunning(`copy-filters:${link.id}`);
                const resetting = action.isRunning(`reset:${link.id}`);
                const revoking = action.isRunning(`revoke:${link.id}`);
                const isFresh = freshLinkId === link.id && fullUrl !== null;
                const copied = copiedTarget?.id === link.id ? copiedTarget.what : null;
                const embedOpen = embedOpenId === link.id;
                const missingTokenTip = "Reset link to get a copyable URL";

                return (
                  <li key={link.id} data-share-link-id={link.id} className="flex flex-col gap-2 px-3.5 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="truncate text-[13px] font-medium text-zinc-900">{link.label}</span>
                        {link.role === "edit" ? (
                          <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] font-medium text-indigo-700">Edit</span>
                        ) : (
                          <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">View</span>
                        )}
                        {link.expired ? (
                          <span
                            title={link.expiresAt ? formatExactTime(link.expiresAt) : undefined}
                            className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800"
                          >
                            Expired
                          </span>
                        ) : link.expiresAt ? (
                          <span title={formatExactTime(link.expiresAt)} className="text-xs text-zinc-500">
                            Expires {formatShortDate(link.expiresAt)}
                          </span>
                        ) : (
                          <span className="text-xs text-zinc-400">No expiry</span>
                        )}
                        {link.embed && embedOrigins.length > 0 && (
                          <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700">Embeddable</span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          variant={isFresh ? "primary" : "secondary"}
                          disabled={!fullUrl || action.running}
                          aria-busy={copying || undefined}
                          title={fullUrl ? "Copy share link" : missingTokenTip}
                          onClick={() => handleCopy(link, false)}
                        >
                          {copying ? (
                            <>
                              <Spinner size={12} className="shrink-0" /> Copying…
                            </>
                          ) : copied === "link" ? (
                            <>
                              <Icon name="check" size={13} className="shrink-0" /> Copied
                            </>
                          ) : (
                            <>
                              <Icon name="copy" size={13} className="shrink-0" /> Copy link
                            </>
                          )}
                        </Button>
                        {/* An edit link opens the editor after sign-in, where presets do not apply. */}
                        {link.role === "view" && (
                          <Button
                            variant="secondary"
                            disabled={!fullUrl || action.running}
                            aria-busy={copyingFiltered || undefined}
                            title={fullUrl ? "Copy share link with current filter values" : missingTokenTip}
                            onClick={() => handleCopy(link, true)}
                          >
                            {copyingFiltered ? (
                              <>
                                <Spinner size={12} className="shrink-0" /> Copying…
                              </>
                            ) : copied === "filtered" ? (
                              <>
                                <Icon name="check" size={13} className="shrink-0" /> Link copied
                              </>
                            ) : (
                              <>
                                <Icon name="filter" size={13} className="shrink-0" /> Copy link with current filters
                              </>
                            )}
                          </Button>
                        )}
                        {link.role === "view" && (
                          <Button
                            variant="secondary"
                            active={embedOpen}
                            aria-expanded={embedOpen}
                            aria-controls={`share-embed-${link.id}`}
                            onClick={() => setEmbedOpenId(embedOpen ? null : link.id)}
                          >
                            <Icon name="code" size={13} className="shrink-0" /> Embed
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          disabled={action.running}
                          aria-busy={resetting || undefined}
                          onClick={() => handleReset(link)}
                        >
                          {resetting ? (
                            <>
                              <Spinner size={12} className="shrink-0 text-indigo-600" /> Resetting…
                            </>
                          ) : (
                            "Reset link"
                          )}
                        </Button>
                        <Button
                          variant="ghost-danger"
                          disabled={action.running}
                          aria-busy={revoking || undefined}
                          onClick={() => handleRevoke(link)}
                        >
                          {revoking ? (
                            <>
                              <Spinner size={12} className="shrink-0 text-red-600" /> Revoking…
                            </>
                          ) : (
                            "Revoke"
                          )}
                        </Button>
                      </div>
                    </div>

                    {link.role === "edit" && <LinkMembers link={link} action={action} onRemove={(member) => handleRemove(link, member)} />}

                    {fullUrl ? (
                      <div
                        className={`flex items-center gap-2 rounded-md border px-2.5 py-1.5 ${
                          isFresh ? "border-indigo-100 bg-indigo-50/50" : "border-zinc-200 bg-zinc-50"
                        }`}
                      >
                        <input
                          type="text"
                          readOnly
                          aria-label={`Share URL for ${link.label}`}
                          value={fullUrl}
                          onFocus={(e) => e.currentTarget.select()}
                          className="min-w-0 flex-1 bg-transparent font-mono text-xs text-zinc-700 outline-none"
                        />
                      </div>
                    ) : (
                      <p className="text-xs text-zinc-500">Reset link to get a copyable URL.</p>
                    )}

                    {embedOpen && (
                      <EmbedPanel
                        link={link}
                        reportName={reportName}
                        embedOrigins={embedOrigins}
                        action={action}
                        copied={copied === "embed"}
                        onSetEmbed={(embed) => handleSetEmbed(link, embed)}
                        onCopy={(code) => handleCopyEmbed(link, code)}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      <div className="flex items-center justify-end border-t border-zinc-200 bg-zinc-50/70 px-5 py-2.5">
        <Button variant="secondary" onClick={onClose}>
          Done
        </Button>
      </div>
    </ModalShell>
  );
}

function LinkMembers({
  link,
  action,
  onRemove,
}: {
  link: ShareLinkSummary;
  action: ReturnType<typeof useAsyncAction<ShareActionKey>>;
  onRemove: (member: ShareLinkMember) => void;
}) {
  const members = link.members ?? [];
  if (members.length === 0) return <p className="text-xs text-zinc-500">No one has joined through this link yet.</p>;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">
        Joined through this link ({members.length})
      </span>
      <ul aria-label={`People who joined through ${link.label}`} className="flex flex-col divide-y divide-zinc-100 rounded-md border border-zinc-100">
        {members.map((member) => {
          const removing = action.isRunning(`remove:${member.userId}`);
          return (
            <li key={member.userId} data-member-email={member.email} className="flex items-center justify-between gap-2 px-2.5 py-1.5">
              <div className="min-w-0">
                <span className="block truncate text-[13px] text-zinc-800">{member.email}</span>
                <span title={formatExactTime(member.joinedAt)} className="block text-[11px] text-zinc-500">
                  Joined {formatShortDate(member.joinedAt)}
                </span>
              </div>
              <Button
                variant="ghost-danger"
                className="shrink-0"
                disabled={action.running}
                aria-busy={removing || undefined}
                aria-label={`Remove ${member.email}`}
                onClick={() => onRemove(member)}
              >
                {removing ? (
                  <>
                    <Spinner size={12} className="shrink-0 text-red-600" /> Removing…
                  </>
                ) : (
                  "Remove"
                )}
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const EMBED_SIZE = { width: 800, height: 600, min: 100, max: 4000 };
const clampPixels = (value: string, fallback: number) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= EMBED_SIZE.min ? Math.min(n, EMBED_SIZE.max) : fallback;
};

function EmbedPanel({
  link,
  reportName,
  embedOrigins,
  action,
  copied,
  onSetEmbed,
  onCopy,
}: {
  link: ShareLinkSummary;
  reportName: string;
  embedOrigins: string[];
  action: ReturnType<typeof useAsyncAction<ShareActionKey>>;
  copied: boolean;
  onSetEmbed: (embed: boolean) => void;
  onCopy: (code: string) => void;
}) {
  const [width, setWidth] = useState(String(EMBED_SIZE.width));
  const [height, setHeight] = useState(String(EMBED_SIZE.height));
  const saving = action.isRunning(`embed:${link.id}`);
  const copying = action.isRunning(`copy-embed:${link.id}`);
  const url = embedUrlOf(link);
  const code = url ? embedCode(url, { width: clampPixels(width, EMBED_SIZE.width), height: clampPixels(height, EMBED_SIZE.height), title: reportName }) : null;
  const serverAllows = embedOrigins.length > 0;
  const allowedSites = embedOrigins.includes("*") ? "any website" : embedOrigins.join(", ");
  const inputClass =
    "h-7 w-20 rounded-md border border-input bg-background px-2 text-[13px] tabular-nums text-foreground outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-primary-soft";

  return (
    <div id={`share-embed-${link.id}`} className="flex flex-col gap-2.5 rounded-md border border-border bg-canvas p-3">
      {serverAllows || link.embed ? (
        <label className="flex items-center gap-2.5 text-[13px] text-foreground">
          <Switch checked={link.embed} disabled={action.running} onChange={onSetEmbed} label="Allow embedding on other websites" />
          <span>Allow embedding on other websites</span>
          {saving && (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Spinner size={12} className="text-primary" /> Saving…
            </span>
          )}
        </label>
      ) : null}
      <p className="text-xs leading-snug text-muted-foreground">
        {serverAllows
          ? `This server lets ${allowedSites} embed it. Anyone who can see a page it is embedded in can open the report.`
          : "Embedding is turned off on this server. Whoever runs it can turn it on with QUERYCAST_EMBED_ORIGINS."}
      </p>
      {link.embed && serverAllows && code && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              Width
              <input type="number" min={EMBED_SIZE.min} max={EMBED_SIZE.max} step={10} value={width} onChange={(e) => setWidth(e.target.value)} className={inputClass} />
            </label>
            <label className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              Height
              <input type="number" min={EMBED_SIZE.min} max={EMBED_SIZE.max} step={10} value={height} onChange={(e) => setHeight(e.target.value)} className={inputClass} />
            </label>
            <span className="text-xs text-muted-foreground">pixels</span>
          </div>
          <textarea
            readOnly
            rows={4}
            aria-label={`Embed code for ${link.label}`}
            value={code}
            onFocus={(e) => e.currentTarget.select()}
            className="w-full resize-none rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-primary-soft"
          />
          <div className="flex justify-end">
            <Button variant="primary" disabled={action.running} aria-busy={copying || undefined} onClick={() => onCopy(code)}>
              {copying ? (
                <>
                  <Spinner size={12} className="shrink-0" /> Copying…
                </>
              ) : copied ? (
                <>
                  <Icon name="check" size={13} className="shrink-0" /> Copied
                </>
              ) : (
                <>
                  <Icon name="copy" size={13} className="shrink-0" /> Copy embed code
                </>
              )}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
