import { Fragment, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { formatExactTime, formatLastEdited } from "../app/formatTime";
import { googleConnectOffered, hasPersonalWorkspace, hasSignIn, isShareViewSession, openPlanUrl, serverAuthMode, warmGoogleConnect, type WorkspaceUsage } from "../app/library";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { LimitError } from "../persistence/httpRepositories";
import type { ReportSummary, SharedReportSummary } from "../persistence/repositories";
import { Button, IconButton } from "./ui/Button";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { AccountMenu } from "./AccountMenu";
import { AiConnectionsDialog } from "./AiConnectionsDialog";
import { GoogleConnectionDialog } from "./GoogleConnectionDialog";
import { ReplaceGoogleAccountPrompt } from "./ReplaceGoogleAccountPrompt";
import { Icon, type IconName } from "./ui/Icon";
import { Popover, returnFocus } from "./ui/Popover";
import { Spinner } from "./ui/Spinner";

function GoogleConnectionButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" size="lg-sm" onClick={() => setOpen(true)}>
        <Icon name="link" size={14} className="shrink-0" />
        <span>
          Google<span className="hidden sm:inline"> connection</span>
        </span>
      </Button>
      {open && <GoogleConnectionDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function AiConnectionsButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" size="lg-sm" onClick={() => setOpen(true)}>
        <Icon name="sparkle" size={14} className="shrink-0" />
        <span>
          AI<span className="hidden sm:inline"> connections</span>
        </span>
      </Button>
      {open && <AiConnectionsDialog onClose={() => setOpen(false)} />}
    </>
  );
}

const SECTIONS = [
  { id: "reports", label: "Reports", href: "/", icon: "bar" },
  { id: "data", label: "Data", href: "/data", icon: "database" },
] as const;

/** The title of a library page, which also switches between its lists. */
export function LibraryHeading({ section, action, children }: { section: (typeof SECTIONS)[number]["id"]; action?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-6">
      <h1 className="sr-only">{SECTIONS.find(({ id }) => id === section)!.label}</h1>
      <div className="flex items-end justify-between gap-4 border-b border-border">
        <nav aria-label="Library" className="flex gap-5 sm:gap-7">
          {SECTIONS.map(({ id, label, href, icon }) => (
            <a
              key={id}
              href={href}
              aria-current={id === section ? "page" : undefined}
              className={`-mb-px inline-flex h-12 items-center gap-2 border-b-2 text-base font-semibold transition-colors duration-200 motion-reduce:transition-none ${
                id === section ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:border-border-strong hover:text-foreground"
              }`}
            >
              <Icon name={icon} size={16} className={`shrink-0 ${id === section ? "text-primary" : ""}`} />
              {label}
            </a>
          ))}
        </nav>
        {action && <div className="pb-2">{action}</div>}
      </div>
      {children && <p className="mt-3 text-sm text-muted-foreground text-pretty">{children}</p>}
    </div>
  );
}

export function LibraryShell({ showSignOut = false, children }: { showSignOut?: boolean; children: ReactNode }) {
  // Google sign-in ready before Connect is clicked, so its window opens inside the click.
  useEffect(() => warmGoogleConnect(), []);
  return (
    <div className="flex min-h-full flex-col bg-zinc-50 text-zinc-900">
      <header className="flex h-12 shrink-0 items-center border-b border-zinc-200 bg-white">
        <div className="mx-auto flex w-full max-w-4xl items-center justify-between gap-4 px-4 sm:px-6">
          <a
            href="/"
            className="-ml-1.5 inline-flex h-8 items-center gap-2 rounded-md px-1.5 text-zinc-900 transition-colors duration-200 hover:bg-zinc-100 motion-reduce:transition-none"
          >
            <img src="/wordmark.svg" alt="QueryCast" className="h-7 w-auto" />
          </a>
          <div className="flex min-w-0 items-center gap-1">
            {!hasSignIn() && googleConnectOffered() && <GoogleConnectionButton />}
            {serverAuthMode() === "none" && !isShareViewSession() && <AiConnectionsButton />}
            {showSignOut && <AccountMenu showDeleteAccount={hasPersonalWorkspace()} />}
          </div>
        </div>
      </header>
      {children}
      {googleConnectOffered() && <ReplaceGoogleAccountPrompt />}
    </div>
  );
}

export function LibraryLoading() {
  return (
    <LibraryShell>
      <main aria-busy="true" className="mx-auto w-full max-w-4xl flex-1 px-4 py-8 sm:px-6 sm:py-12">
        <span className="sr-only">Loading</span>
        <div className="mb-6">
          <div className="flex h-[53px] items-center justify-between gap-4 border-b border-border">
            <div className="flex gap-5 sm:gap-7">
              <div className="h-5 w-20 animate-pulse rounded bg-zinc-200 motion-reduce:animate-none" />
              <div className="h-5 w-14 animate-pulse rounded bg-zinc-200 motion-reduce:animate-none" />
            </div>
            <div className="h-9 w-28 animate-pulse rounded-md bg-zinc-200 motion-reduce:animate-none" />
          </div>
          <div className="mt-3 h-5 w-20 animate-pulse rounded bg-zinc-100 motion-reduce:animate-none" />
        </div>
        <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
          <ul className="divide-y divide-zinc-100" aria-hidden="true">
            {[0, 1, 2].map((i) => (
              <li key={i} className="flex items-center gap-3 px-4 py-3">
                <div className="size-9 shrink-0 animate-pulse rounded-lg bg-zinc-100 motion-reduce:animate-none" />
                <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className={`h-4 animate-pulse rounded bg-zinc-200 motion-reduce:animate-none ${i === 1 ? "w-52" : "w-40"}`} />
                  <div className="h-3 w-24 animate-pulse rounded bg-zinc-100 motion-reduce:animate-none" />
                </div>
                <div className="size-8 shrink-0 animate-pulse rounded-md bg-zinc-100 motion-reduce:animate-none" />
              </li>
            ))}
          </ul>
        </div>
      </main>
    </LibraryShell>
  );
}

export function LibraryNotFound({ showSignOut, data = false }: { showSignOut: boolean; data?: boolean }) {
  return (
    <LibraryShell showSignOut={showSignOut}>
      <main className="mx-auto flex w-full max-w-4xl flex-1 items-center justify-center px-4 py-12 sm:px-6">
        <section className="w-full max-w-md rounded-2xl border border-zinc-200 bg-white px-6 py-12 text-center shadow-xs">
          <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-xl bg-zinc-100 text-zinc-500">
            <Icon name={data ? "database" : "page"} size={24} />
          </div>
          <h1 className="text-lg font-semibold text-zinc-900 text-balance">{data ? "Data not found" : "Report not found"}</h1>
          <p className="mt-2 text-sm text-zinc-500 text-pretty">
            {data ? "It may have been deleted, or its owner hasn’t shared it with the workspace." : "This report may have been deleted, or the link may be incorrect."}
          </p>
          <a
            href={data ? "/data" : "/"}
            className="mt-6 inline-flex h-9 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-semibold text-white shadow-sm transition-all duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-primary-hover active:bg-primary-pressed active:scale-[0.98] motion-reduce:transition-none motion-reduce:transform-none"
          >
            <Icon name="arrowLeft" size={14} className="shrink-0" />
            {data ? "Back to data" : "Back to library"}
          </a>
        </section>
      </main>
    </LibraryShell>
  );
}

function StatusPage({ icon, title, children }: { icon: IconName; title: string; children: ReactNode }) {
  return (
    <div className="flex min-h-full flex-col bg-zinc-50 text-zinc-900">
      <header className="flex h-12 shrink-0 items-center border-b border-zinc-200 bg-white">
        <div className="mx-auto flex w-full max-w-4xl items-center gap-2 px-4 sm:px-6">
          <img src="/wordmark.svg" alt="QueryCast" className="h-7 w-auto" />
        </div>
      </header>
      <main className="mx-auto flex w-full max-w-4xl flex-1 items-center justify-center px-4 py-12 sm:px-6">
        <section className="w-full max-w-md rounded-2xl border border-zinc-200 bg-white px-6 py-12 text-center shadow-xs">
          <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-xl bg-zinc-100 text-zinc-500">
            <Icon name={icon} size={24} />
          </div>
          <h1 className="text-lg font-semibold text-zinc-900 text-balance">{title}</h1>
          {children}
        </section>
      </main>
    </div>
  );
}

const SHARE_STATUS = {
  expired: {
    icon: "clock",
    title: "This link has expired",
    body: "Access for this share link has ended. Ask the report's owner for a new link.",
  },
  removed: {
    icon: "link",
    title: "This report has been removed",
    body: "It was taken down by the people who run this server.",
  },
  inactive: {
    icon: "link",
    title: "This link is no longer active",
    body: "This share link may have been revoked, reset, or the address may be incorrect.",
  },
} as const;

export function ShareLinkStatusPage({ status }: { status: keyof typeof SHARE_STATUS }) {
  const copy = SHARE_STATUS[status];
  return (
    <StatusPage icon={copy.icon} title={copy.title}>
      <p className="mt-2 text-sm text-zinc-500 text-pretty">{copy.body}</p>
    </StatusPage>
  );
}

export function AppErrorPage() {
  return (
    <StatusPage icon="warning" title="Something went wrong">
      <p className="mt-2 text-sm text-zinc-500 text-pretty">QueryCast hit an unexpected problem. Reload the page to try again.</p>
      <div className="mt-6 flex justify-center">
        <Button variant="primary" size="xl" onClick={() => window.location.reload()}>
          <Icon name="refresh" size={14} className="shrink-0" />
          Reload
        </Button>
      </div>
    </StatusPage>
  );
}

export function LibraryError({ showSignOut, retrying, onRetry }: { showSignOut: boolean; retrying: boolean; onRetry: () => void }) {
  return (
    <LibraryShell showSignOut={showSignOut}>
      <main className="mx-auto flex w-full max-w-4xl flex-1 items-center justify-center px-4 py-12 sm:px-6">
        <section className="w-full max-w-md rounded-2xl border border-zinc-200 bg-white px-6 py-12 text-center shadow-xs">
          <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-xl bg-red-50 text-red-600">
            <Icon name="warning" size={24} />
          </div>
          <h1 className="text-lg font-semibold text-zinc-900 text-balance">Could not load reports</h1>
          <p className="mt-2 text-sm text-zinc-500 text-pretty">
            Check your connection or storage access and try again.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
            <Button variant="primary" size="xl" onClick={onRetry} disabled={retrying} aria-busy={retrying || undefined}>
              {retrying ? <Spinner size={14} className="shrink-0" /> : <Icon name="refresh" size={14} className="shrink-0" />}
              {retrying ? "Retrying…" : "Try again"}
            </Button>
          </div>
        </section>
      </main>
    </LibraryShell>
  );
}

export type Feedback = {
  kind: "success" | "error";
  message: string;
  href?: string;
  upgradeUrl?: string;
};

export function FeedbackBanner({ feedback, onDismiss, children }: { feedback: Feedback; onDismiss: () => void; children?: ReactNode }) {
  return (
    <div
      role={feedback.kind === "error" ? "alert" : "status"}
      aria-live="polite"
      className={`mb-4 flex items-center gap-2 rounded-lg border px-3 py-2 text-sm shadow-xs ${
        feedback.kind === "error" ? "border-red-200 bg-red-50 text-red-800" : "border-zinc-200 bg-white text-zinc-700"
      }`}
    >
      <Icon
        name={feedback.kind === "error" ? "warning" : "check"}
        size={16}
        className={`shrink-0 ${feedback.kind === "error" ? "text-red-600" : "text-emerald-600"}`}
      />
      <span className="min-w-0 flex-1 break-words">{feedback.message}</span>
      {feedback.href && (
        <a
          href={feedback.href}
          className="shrink-0 rounded-md px-2 py-1 text-xs font-semibold text-indigo-600 transition-colors duration-200 hover:bg-indigo-50 hover:text-indigo-700"
        >
          Open
        </a>
      )}
      {children}
      <IconButton label={feedback.kind === "error" ? "Dismiss error" : "Dismiss notice"} className="shrink-0" onClick={onDismiss}>
        <Icon name="x" size={14} />
      </IconButton>
    </div>
  );
}

type LibraryPageProps = {
  /** `null` when they have no library of their own, only reports shared with them. */
  reports: ReportSummary[] | null;
  shared?: SharedReportSummary[];
  showSignOut: boolean;
  onCreate: () => Promise<void>;
  onCreateSample: () => Promise<void>;
  onRename: (id: string, name: string) => Promise<void>;
  onDuplicate: (id: string) => Promise<ReportSummary | null>;
  onDelete: (id: string) => Promise<void>;
  /** Absent when they have no library to copy into. */
  onSaveCopy?: (id: string) => Promise<ReportSummary>;
  /** Present on a server that limits workspaces. */
  usage?: WorkspaceUsage | null;
};

const MB = 1024 * 1024;
const formatStorage = (bytes: number) => (bytes >= 1024 * MB ? `${Number((bytes / (1024 * MB)).toFixed(1))} GB` : `${Math.round(bytes / MB)} MB`);

function usageSummary(count: number, usage: WorkspaceUsage | null | undefined): string {
  const reports = `${count} ${count === 1 ? "report" : "reports"}`;
  if (!usage) return reports;
  const parts = [usage.maxReports === null ? reports : `${count} of ${usage.maxReports} reports`];
  if (usage.storageBytes !== null) parts.push(`${formatStorage(usage.storageUsedBytes)} of ${formatStorage(usage.storageBytes)} used`);
  return parts.join(" · ");
}

const errorFeedback = (err: unknown, fallback: string): Feedback =>
  err instanceof LimitError
    ? { kind: "error", message: err.message, ...(err.upgradeUrl && { upgradeUrl: err.upgradeUrl }) }
    : { kind: "error", message: fallback };

export function LibraryPage({ reports, shared = [], showSignOut, onCreate, onCreateSample, onRename, onDuplicate, onDelete, onSaveCopy, usage }: LibraryPageProps) {
  const [now, setNow] = useState(() => Date.now());
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ReportSummary | null>(null);
  const [recentCopyId, setRecentCopyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [leavingPlan, setLeavingPlan] = useState(false);
  const createAction = useAsyncAction<"blank" | "sample">();
  const rowAction = useAsyncAction<string>();
  const planAction = useAsyncAction();
  const creating = createAction.running;
  const creatingSample = createAction.runningKey === "sample";
  const busyId = rowAction.runningKey;
  const openingPlan = planAction.running || leavingPlan;

  useEffect(() => {
    const reset = () => setLeavingPlan(false);
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);

  const openPlan = (url: string) => {
    if (leavingPlan) return;
    void planAction.run(
      async () => {
        try {
          await openPlanUrl(url);
          setLeavingPlan(true);
        } catch (err) {
          setFeedback({ kind: "error", message: err instanceof Error ? err.message : "Could not open plan settings. Try again." });
        }
      },
    );
  };

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!recentCopyId) return;
    const timer = window.setTimeout(() => setRecentCopyId(null), 2500);
    return () => window.clearTimeout(timer);
  }, [recentCopyId]);

  const handleCreate = (sample = false) => {
    setFeedback(null);
    void createAction.run(
      async () => {
        try {
          await (sample ? onCreateSample() : onCreate());
        } catch (err) {
          setFeedback(errorFeedback(err, sample ? "Could not create the sample report. Try again." : "Could not create a new report. Try again."));
        }
      },
      { key: sample ? "sample" : "blank" },
    );
  };

  const handleRename = (report: ReportSummary, nextName: string) => {
    setFeedback(null);
    void rowAction.run(
      async () => {
        try {
          await onRename(report.id, nextName);
          setRenamingId(null);
          setFeedback({ kind: "success", message: `Renamed to “${nextName}”` });
        } catch {
          setFeedback({ kind: "error", message: `Could not rename “${report.name}”. Try again.` });
        }
      },
      { key: report.id },
    );
  };

  const handleDuplicate = (report: ReportSummary) => {
    setFeedback(null);
    void rowAction.run(
      async () => {
        try {
          const copy = await onDuplicate(report.id);
          if (copy) {
            setRecentCopyId(copy.id);
            setFeedback({
              kind: "success",
              message: `Duplicated as “${copy.name}”`,
              href: `/r/${encodeURIComponent(copy.id)}`,
            });
          }
        } catch (err) {
          setFeedback(errorFeedback(err, `Could not duplicate “${report.name}”. Try again.`));
        }
      },
      { key: report.id },
    );
  };

  const handleSaveCopy = (report: SharedReportSummary) => {
    if (!onSaveCopy) return;
    setFeedback(null);
    void rowAction.run(
      async () => {
        try {
          const copy = await onSaveCopy(report.id);
          setRecentCopyId(copy.id);
          setFeedback({ kind: "success", message: `Saved a copy as “${copy.name}”`, href: `/r/${encodeURIComponent(copy.id)}` });
        } catch (err) {
          setFeedback(errorFeedback(err, `Could not save a copy of “${report.name}”. Try again.`));
        }
      },
      { key: report.id },
    );
  };

  const ownActions = (report: ReportSummary): RowAction[] => [
    { label: "Rename", icon: "edit", onSelect: () => setRenamingId(report.id) },
    ...(report.takenDown ? [] : [{ label: "Duplicate", icon: "copy" as const, onSelect: () => void handleDuplicate(report) }]),
    { label: "Delete", icon: "trash", danger: true, onSelect: () => setDeleting(report) },
  ];
  // A shared report is the owner's to rename or delete: only a copy of it is the user's.
  const sharedActions = (report: SharedReportSummary): RowAction[] =>
    onSaveCopy ? [{ label: "Save a copy", icon: "copy", onSelect: () => void handleSaveCopy(report) }] : [];

  const sharedList =
    shared.length > 0 ? (
      <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-xs">
        <ul className="divide-y divide-zinc-100" aria-label="Shared with me">
          {shared.map((report) => (
            <ReportRow
              key={report.id}
              report={report}
              owner={report.owner}
              now={now}
              renaming={false}
              busy={busyId === report.id}
              highlighted={false}
              actions={sharedActions(report)}
              onCancelRename={() => undefined}
              onCommitRename={() => undefined}
            />
          ))}
        </ul>
      </div>
    ) : null;

  const feedbackBanner = feedback && (
    <FeedbackBanner feedback={feedback} onDismiss={() => setFeedback(null)}>
      {feedback.upgradeUrl && (
        <button
          type="button"
          disabled={openingPlan}
          aria-busy={openingPlan || undefined}
          onClick={() => openPlan(feedback.upgradeUrl!)}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-semibold text-primary transition-colors duration-200 hover:bg-red-100/70 hover:text-primary-hover disabled:opacity-60"
        >
          {openingPlan && <Spinner size={12} className="shrink-0" />}
          {openingPlan ? "Opening…" : "Upgrade"}
        </button>
      )}
    </FeedbackBanner>
  );

  if (reports === null) {
    // No library of their own (someone outside a self-host allow-list): only what was shared with them.
    return (
      <LibraryShell showSignOut={showSignOut}>
        <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8 sm:px-6 sm:py-12">
          <div className="mb-6 min-w-0">
            <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 text-balance">Shared with me</h1>
            <p className="mt-1 text-sm text-zinc-500">
              {shared.length} {shared.length === 1 ? "report" : "reports"}
            </p>
          </div>
          {feedbackBanner}
          {sharedList ?? (
            <section className="rounded-2xl border border-zinc-200 bg-white px-6 py-12 text-center shadow-xs sm:py-16">
              <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-xl bg-zinc-100 text-zinc-500">
                <Icon name="link" size={24} />
              </div>
              <h2 className="text-base font-semibold text-zinc-900 text-balance">Nothing is shared with you</h2>
              <p className="mx-auto mt-1 max-w-sm text-sm text-zinc-500 text-pretty">
                Reports appear here once someone sends you an edit link and you open it.
              </p>
            </section>
          )}
        </main>
      </LibraryShell>
    );
  }

  const handleDelete = () => {
    if (!deleting) return;
    const target = deleting;
    setFeedback(null);
    void rowAction.run(
      async () => {
        try {
          await onDelete(target.id);
          setDeleting(null);
          setFeedback({ kind: "success", message: `Deleted “${target.name}”` });
        } catch {
          setDeleting(null);
          setFeedback({ kind: "error", message: `Could not delete “${target.name}”. Try again.` });
        }
      },
      { key: target.id },
    );
  };

  return (
    <LibraryShell showSignOut={showSignOut}>
      <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8 sm:px-6 sm:py-12">
        <LibraryHeading
          section="reports"
          action={
            reports.length > 0 && (
              <Button
                variant="primary"
                size="xl"
                className="shrink-0 whitespace-nowrap"
                onClick={() => handleCreate()}
                disabled={creating}
                aria-busy={creating || undefined}
              >
                {creating ? <Spinner size={14} className="shrink-0" /> : <Icon name="plus" size={14} className="shrink-0" />}
                {creating ? "Creating…" : "New report"}
              </Button>
            )
          }
        >
          {(reports.length > 0 || usage) && (
            <>
              {usageSummary(reports.length, usage)}
              {(usage?.upgradeUrl || usage?.manageUrl) && (
                <>
                  {" · "}
                  <button
                    type="button"
                    disabled={openingPlan}
                    aria-busy={openingPlan || undefined}
                    onClick={() => openPlan((usage.upgradeUrl ?? usage.manageUrl)!)}
                    className="inline-flex items-center gap-1 font-medium text-primary transition-colors duration-200 hover:text-primary-hover disabled:opacity-60"
                  >
                    {openingPlan && <Spinner size={12} className="shrink-0" />}
                    {openingPlan ? "Opening…" : usage.upgradeUrl ? "Upgrade" : "Manage plan"}
                  </button>
                </>
              )}
            </>
          )}
        </LibraryHeading>

        {feedbackBanner}

        {reports.length === 0 ? (
          <section className="rounded-2xl border border-zinc-200 bg-white px-6 py-12 text-center shadow-xs sm:py-16">
            <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
              <Icon name="bar" size={24} />
            </div>
            <h2 className="text-base font-semibold text-zinc-900 text-balance">Create your first report</h2>
            <p className="mx-auto mt-1 max-w-sm text-sm text-zinc-500 text-pretty">
              Add a data source, place charts on pages, and share your work. New here? Start from a sample report
              on a fictional shop’s orders.
            </p>
            <div className="mt-6 flex flex-col items-stretch justify-center gap-2 sm:flex-row sm:items-center">
              <Button
                variant="primary"
                size="xl"
                onClick={() => handleCreate()}
                disabled={creating}
                aria-busy={(creating && !creatingSample) || undefined}
              >
                {creating && !creatingSample ? <Spinner size={14} className="shrink-0" /> : <Icon name="plus" size={14} className="shrink-0" />}
                {creating && !creatingSample ? "Creating…" : "New report"}
              </Button>
              <Button size="xl" onClick={() => handleCreate(true)} disabled={creating} aria-busy={creatingSample || undefined}>
                {creatingSample ? <Spinner size={14} className="shrink-0 text-indigo-600" /> : <Icon name="bar" size={14} className="shrink-0" />}
                {creatingSample ? "Creating…" : "Try a sample report"}
              </Button>
            </div>
          </section>
        ) : (
          <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-xs">
            <ul className="divide-y divide-zinc-100">
              {reports.map((report) => (
                <ReportRow
                  key={report.id}
                  report={report}
                  now={now}
                  renaming={renamingId === report.id}
                  busy={busyId === report.id}
                  highlighted={recentCopyId === report.id}
                  actions={ownActions(report)}
                  onCancelRename={() => setRenamingId(null)}
                  onCommitRename={(name) => void handleRename(report, name)}
                />
              ))}
            </ul>
          </div>
        )}

        {sharedList && (
          <section aria-labelledby="shared-with-me-heading" className="mt-10">
            <div className="mb-3 flex items-baseline justify-between gap-4">
              <h2 id="shared-with-me-heading" className="text-base font-semibold tracking-tight text-zinc-900">
                Shared with me
              </h2>
              <p className="text-sm text-zinc-500">
                {shared.length} {shared.length === 1 ? "report" : "reports"}
              </p>
            </div>
            {sharedList}
          </section>
        )}
      </main>

      {deleting && (
        <ConfirmDialog
          title="Delete report"
          confirmLabel="Delete"
          busyLabel="Deleting…"
          busy={busyId === deleting.id}
          onConfirm={handleDelete}
          onCancel={() => setDeleting(null)}
        >
          <span className="font-medium text-zinc-900">{deleting.name}</span> will be deleted. This can’t be undone. Its data stays on the{" "}
          <a href="/data" className="font-medium text-indigo-700 hover:underline">
            Data
          </a>{" "}
          page.
        </ConfirmDialog>
      )}
    </LibraryShell>
  );
}

export type RowAction = { label: string; icon: IconName; onSelect: () => void; danger?: boolean };

function ReportRow({
  report,
  owner,
  now,
  renaming,
  busy,
  highlighted,
  actions,
  onCancelRename,
  onCommitRename,
}: {
  report: ReportSummary;
  owner?: string | null;
  now: number;
  renaming: boolean;
  busy: boolean;
  highlighted: boolean;
  actions: RowAction[];
  onCancelRename: () => void;
  onCommitRename: (name: string) => void;
}) {
  // Only the connection's owner is told about its sources that stopped refreshing.
  const broken = report.brokenSources ?? 0;
  const brokenNote =
    broken > 0 ? `${broken} ${broken === 1 ? "data source" : "data sources"} on your Google connection can't refresh. See Google connection.` : null;

  if (renaming) {
    return (
      <InlineRenameRow
        name={report.name}
        label="Report name"
        busy={busy}
        onCancel={onCancelRename}
        onCommit={onCommitRename}
      />
    );
  }

  return (
    <li
      className={`flex items-center gap-2 transition-colors duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
        highlighted ? "bg-indigo-50/50" : "hover:bg-zinc-50"
      }`}
    >
      <a
        href={`/r/${encodeURIComponent(report.id)}`}
        className="group flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500"
      >
        <span className="relative flex size-9 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-500 transition-colors duration-200 group-hover:bg-indigo-50 group-hover:text-indigo-600 motion-reduce:transition-none">
          <Icon name="bar" size={16} />
          {brokenNote && (
            <span
              data-testid="library-broken-dot"
              title={brokenNote}
              className="absolute -right-1 -top-1 size-2.5 rounded-full bg-amber-500 ring-2 ring-white"
            />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium text-zinc-900 transition-colors duration-200 group-hover:text-indigo-600 motion-reduce:transition-none">
              {report.name}
              {brokenNote && <span className="sr-only">. {brokenNote}</span>}
            </span>
            {owner && <span className="truncate text-xs text-zinc-500">Shared by {owner}</span>}
            {report.takenDown && <span className="text-xs text-red-700">Taken down: its links and shares show it as removed</span>}
          </span>
          <time
            dateTime={report.updatedAt}
            title={formatExactTime(report.updatedAt)}
            className="shrink-0 text-xs tabular-nums text-zinc-500"
          >
            {formatLastEdited(report.updatedAt, now)}
          </time>
        </span>
      </a>
      <div className="shrink-0 pr-3">
        {actions.length > 0 ? (
          <RowMenu name={report.name} busy={busy} actions={actions} />
        ) : (
          <span className="block size-8" aria-hidden="true" />
        )}
      </div>
    </li>
  );
}

export function InlineRenameRow({
  name,
  label,
  busy,
  onCancel,
  onCommit,
}: {
  name: string;
  label: string;
  busy: boolean;
  onCancel: () => void;
  onCommit: (name: string) => void;
}) {
  const [draft, setDraft] = useState(name);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (trimmed === name) {
      onCancel();
      return;
    }
    onCommit(trimmed);
  };

  return (
    <li className="bg-indigo-50/40">
      <form onSubmit={submit} className="flex flex-wrap items-center gap-2 px-4 py-2 sm:flex-nowrap sm:gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
          <Icon name="edit" size={16} />
        </span>
        <input
          ref={inputRef}
          value={draft}
          disabled={busy}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onCancel();
            }
          }}
          aria-label={label}
          spellCheck={false}
          className="h-9 min-w-0 flex-1 rounded-md border border-indigo-400 bg-white px-3 text-sm font-medium text-zinc-900 outline-none ring-2 ring-indigo-100 disabled:bg-zinc-50 disabled:text-zinc-400"
        />
        <div className="flex w-full shrink-0 items-center justify-end gap-2 sm:w-auto">
          <Button
            type="button"
            variant="ghost"
            size="lg-xs"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onCancel}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="lg-xs"
            disabled={busy || draft.trim() === ""}
            aria-busy={busy || undefined}
          >
            {busy ? (
              <>
                <Spinner size={12} className="shrink-0" /> Saving…
              </>
            ) : (
              "Save"
            )}
          </Button>
        </div>
      </form>
    </li>
  );
}

export function RowMenu({ name, busy, actions }: { name: string; busy: boolean; actions: RowAction[] }) {
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const close = () => {
    setOpen(false);
    returnFocus(anchor?.querySelector("button"));
  };

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [open]);

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      items[(idx + 1) % items.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      items[(idx - 1 + items.length) % items.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  const itemClass =
    "flex h-8 w-full items-center gap-2 whitespace-nowrap rounded-md px-2 text-left text-sm text-zinc-700 transition-colors duration-200 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:bg-zinc-100 focus-visible:text-zinc-900 focus-visible:outline-none";
  const dangerItemClass =
    "flex h-8 w-full items-center gap-2 whitespace-nowrap rounded-md px-2 text-left text-sm text-red-600 transition-colors duration-200 hover:bg-red-50 hover:text-red-700 focus-visible:bg-red-50 focus-visible:text-red-700 focus-visible:outline-none";

  return (
    <>
      <span ref={setAnchor} className="inline-flex">
        <IconButton
          label={`Actions for ${name}`}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={busy}
          tone="subtle"
          size="lg"
          active={open}
          onClick={() => setOpen((prev) => !prev)}
        >
          {busy ? <Spinner size={14} className="text-indigo-600" /> : <Icon name="more" size={16} />}
        </IconButton>
      </span>
      <Popover label={`Actions for ${name}`} anchor={anchor} open={open} onClose={close} align="end" width={200}>
        <div
          ref={menuRef}
          role="menu"
          aria-label={`Actions for ${name}`}
          onKeyDown={onMenuKeyDown}
          className="flex flex-col p-1"
        >
          {actions.map((action, i) => (
            <Fragment key={action.label}>
              {action.danger && i > 0 && <div role="separator" className="my-1 border-t border-zinc-100" />}
              <button
                type="button"
                role="menuitem"
                className={action.danger ? dangerItemClass : itemClass}
                onClick={() => {
                  setOpen(false);
                  action.onSelect();
                }}
              >
                <Icon name={action.icon} size={14} className={action.danger ? "shrink-0" : "shrink-0 text-zinc-500"} />
                {action.label}
              </button>
            </Fragment>
          ))}
        </div>
      </Popover>
    </>
  );
}
