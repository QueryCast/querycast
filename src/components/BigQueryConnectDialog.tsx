import { useEffect, useEffectEvent, useState, type FormEvent } from "react";
import {
  BIGQUERY_READONLY_SCOPE,
  connectGoogle,
  loadGoogleConnection,
  preloadGoogleSignIn,
  type GoogleConnection,
} from "../app/googleConnection";
import { googleConnectFlow, googleConnectionDeps } from "../app/library";
import { useBigQueryBindings } from "../app/bigqueryBindings";
import { useBoundSources } from "../app/sheetBindings";
import { addBigQuerySource } from "../data/actions";
import { parseBigQueryTablePath, validateBigQueryParts } from "../data/bigquery";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { ModalShell } from "./datasource/ModalShell";
import { Button, IconButton } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Notice } from "./ui/Notice";
import { Spinner } from "./ui/Spinner";

export function BigQueryConnectDialog({ onClose }: { onClose: () => void }) {
  const [connection, setConnection] = useState<GoogleConnection | null>(null);
  const [separateFields, setSeparateFields] = useState(false);
  const [tablePath, setTablePath] = useState("");
  const [projectId, setProjectId] = useState("");
  const [datasetId, setDatasetId] = useState("");
  const [tableId, setTableId] = useState("");
  const [showBillingOverride, setShowBillingOverride] = useState(false);
  const [billingProjectId, setBillingProjectId] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  const load = useAsyncAction();
  const grant = useAsyncAction({ successMs: 0 });
  const submitAction = useAsyncAction({ successMs: 0 });

  const runLoad = load.run;
  const refreshConnection = () =>
    runLoad(async () => setConnection(await loadGoogleConnection(googleConnectionDeps())), {
      formatError: (err) => (err instanceof Error ? err.message : "Couldn't check your Google connection. Try again."),
    });
  const refreshOnOpen = useEffectEvent(refreshConnection);

  useEffect(() => {
    preloadGoogleSignIn();
    void refreshOnOpen();
  }, []);

  const hasBigQueryAccess = Boolean(
    connection?.connected && connection.status === "active" && connection.scopes.includes(BIGQUERY_READONLY_SCOPE),
  );
  const busy = grant.running || submitAction.running;

  const grantBigQueryAccess = () => {
    setValidationError(null);
    submitAction.clearOutcome();
    void grant.run(
      async () => {
        const flow = googleConnectFlow("bigquery");
        if (!flow) throw new Error("Google sign-in isn't set up on this server.");
        const result = await connectGoogle(googleConnectionDeps(), flow, { purpose: "bigquery" });
        if (!result) return null;
        useBoundSources.getState().clearReconnected();
        useBigQueryBindings.getState().clearReconnected();
        const updated = await loadGoogleConnection(googleConnectionDeps());
        setConnection(updated);
        return result;
      },
      {
        successMessage: (result) =>
          result ? (result.email ? `BigQuery access granted for ${result.email}.` : "BigQuery access granted.") : null,
        formatError: (err) => (err instanceof Error ? err.message : "Couldn't grant BigQuery access. Try again."),
      },
    );
  };

  const toggleSeparateFields = () => {
    setValidationError(null);
    if (!separateFields) {
      const parsed = parseBigQueryTablePath(tablePath);
      if (parsed.ok) {
        setProjectId(parsed.ref.projectId);
        setDatasetId(parsed.ref.datasetId);
        setTableId(parsed.ref.tableId);
      }
      setSeparateFields(true);
    } else {
      const parts = [projectId.trim(), datasetId.trim(), tableId.trim()].filter(Boolean);
      if (parts.length === 3) setTablePath(parts.join("."));
      setSeparateFields(false);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !hasBigQueryAccess) return;
    setValidationError(null);
    submitAction.clearOutcome();

    const billing = showBillingOverride ? billingProjectId : null;
    const validated = separateFields
      ? validateBigQueryParts({ projectId, datasetId, tableId, billingProjectId: billing })
      : parseBigQueryTablePath(tablePath, billing);

    if (!validated.ok) {
      setValidationError(validated.error);
      return;
    }

    void submitAction.run(
      async () => {
        await addBigQuerySource(validated.ref);
        onClose();
      },
      {
        formatError: (err) => (err instanceof Error ? err.message : "Couldn't connect that BigQuery table. Try again."),
      },
    );
  };

  const loadError = load.outcome?.kind === "error" ? load.outcome.message : null;
  const grantError = grant.outcome?.kind === "error" ? grant.outcome.message : null;
  const submitError = submitAction.outcome?.kind === "error" ? submitAction.outcome.message : null;
  const formError = validationError ?? submitError;
  const canSubmit =
    hasBigQueryAccess &&
    !busy &&
    (separateFields ? Boolean(projectId.trim() && datasetId.trim() && tableId.trim()) : Boolean(tablePath.trim()));

  return (
    <ModalShell
      label="Connect BigQuery table"
      className="max-w-md"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-5 py-3.5">
        <div className="flex items-center gap-2">
          <Icon name="database" size={16} className="text-indigo-600" />
          <h2 className="text-sm font-semibold text-zinc-900">Connect BigQuery table</h2>
        </div>
        <IconButton label="Close BigQuery dialog" onClick={onClose} disabled={busy}>
          <Icon name="x" size={16} />
        </IconButton>
      </div>

      <form onSubmit={handleSubmit} className="flex flex-col">
        <div className="flex flex-col gap-4 px-5 py-4 text-[13px] leading-5 text-zinc-600">
          <Notice tone="info" size="md" data-testid="bigquery-owner-notice">
            <span className="font-semibold text-zinc-900">Every viewer sees what your Google account can read.</span>{" "}
            Queries run live on the server using your Google credentials, so BigQuery row-level access policies and{" "}
            <code className="rounded bg-white/80 px-1 py-0.5 text-[11px] font-mono text-zinc-800">SESSION_USER()</code>{" "}
            apply to your account.
          </Notice>

          {connection === null && !loadError && (
            <div aria-busy="true" className="flex h-12 items-center gap-2 rounded-lg border border-zinc-200 px-3 text-zinc-500">
              <Spinner size={14} className="shrink-0 text-indigo-600" />
              Checking Google connection…
            </div>
          )}

          {loadError && (
            <Notice
              tone="error"
              size="md"
              action={
                <Button
                  type="button"
                  variant="secondary"
                  className="shrink-0"
                  disabled={load.running}
                  aria-busy={load.running || undefined}
                  onClick={() => void refreshConnection()}
                >
                  {load.running ? <Spinner size={12} className="shrink-0" /> : null}
                  {load.running ? "Retrying…" : "Retry"}
                </Button>
              }
            >
              {loadError}
            </Notice>
          )}

          {connection && !hasBigQueryAccess && (
            <div className="flex flex-col gap-2.5 rounded-lg border border-zinc-200 bg-zinc-50 p-3.5" data-testid="bigquery-consent-step">
              <div className="text-xs font-semibold text-zinc-900">
                {connection.connected && connection.status === "active"
                  ? "Grant read-only BigQuery access"
                  : connection.connected && connection.status === "broken"
                    ? "Reconnect Google for BigQuery"
                    : "Connect Google for BigQuery"}
              </div>
              <p className="text-xs text-zinc-600">
                {connection.connected && connection.status === "active"
                  ? `Connected as ${connection.email || "your Google account"} for Sheets. Allow read-only BigQuery access to query tables and views.`
                  : "Sign in with Google and allow read-only BigQuery access so the server can run queries for this report."}
              </p>
              <div>
                <Button
                  type="button"
                  variant="primary"
                  disabled={busy}
                  aria-busy={grant.running || undefined}
                  onClick={grantBigQueryAccess}
                >
                  {grant.running ? (
                    <>
                      <Spinner size={12} className="shrink-0" /> Connecting…
                    </>
                  ) : connection.connected && connection.status === "active" ? (
                    "Grant BigQuery access"
                  ) : (
                    "Connect Google for BigQuery"
                  )}
                </Button>
              </div>
              {grantError && (
                <Notice tone="error" size="md">
                  {grantError}
                </Notice>
              )}
            </div>
          )}

          {hasBigQueryAccess && (
            <>
              {grant.outcome?.kind === "success" && (
                <Notice tone="success" size="md">
                  {grant.outcome.message}
                </Notice>
              )}

              <div className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor={separateFields ? "bq-project-id" : "bq-table-path"} className="text-xs font-medium text-zinc-800">
                    {separateFields ? "BigQuery table or view" : "Table or view path"}
                  </label>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={toggleSeparateFields}
                    className="text-xs font-medium text-indigo-600 hover:text-indigo-700 disabled:opacity-50"
                  >
                    {separateFields ? "Paste full path" : "Enter parts separately"}
                  </button>
                </div>

                {!separateFields ? (
                  <div className="flex flex-col gap-1">
                    <input
                      id="bq-table-path"
                      autoFocus
                      disabled={busy}
                      value={tablePath}
                      onChange={(e) => {
                        setTablePath(e.target.value);
                        setValidationError(null);
                      }}
                      placeholder="project.dataset.table"
                      className="h-8 rounded-md border border-zinc-200 px-2.5 font-mono text-xs text-zinc-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 disabled:bg-zinc-50 disabled:text-zinc-400"
                    />
                    <span className="text-[11px] text-zinc-500">
                      Tables and views only. Paste as <code className="font-mono">project.dataset.table</code>.
                    </span>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-2">
                    <div className="flex flex-col gap-1">
                      <label htmlFor="bq-project-id" className="text-[11px] font-medium text-zinc-600">
                        Project ID
                      </label>
                      <input
                        id="bq-project-id"
                        autoFocus
                        disabled={busy}
                        value={projectId}
                        onChange={(e) => {
                          setProjectId(e.target.value);
                          setValidationError(null);
                        }}
                        placeholder="my-gcp-project"
                        className="h-8 rounded-md border border-zinc-200 px-2.5 font-mono text-xs text-zinc-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 disabled:bg-zinc-50"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="flex flex-col gap-1">
                        <label htmlFor="bq-dataset-id" className="text-[11px] font-medium text-zinc-600">
                          Dataset ID
                        </label>
                        <input
                          id="bq-dataset-id"
                          disabled={busy}
                          value={datasetId}
                          onChange={(e) => {
                            setDatasetId(e.target.value);
                            setValidationError(null);
                          }}
                          placeholder="analytics"
                          className="h-8 rounded-md border border-zinc-200 px-2.5 font-mono text-xs text-zinc-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 disabled:bg-zinc-50"
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <label htmlFor="bq-table-id" className="text-[11px] font-medium text-zinc-600">
                          Table or view ID
                        </label>
                        <input
                          id="bq-table-id"
                          disabled={busy}
                          value={tableId}
                          onChange={(e) => {
                            setTableId(e.target.value);
                            setValidationError(null);
                          }}
                          placeholder="orders"
                          className="h-8 rounded-md border border-zinc-200 px-2.5 font-mono text-xs text-zinc-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 disabled:bg-zinc-50"
                        />
                      </div>
                    </div>
                  </div>
                )}

                <div className="pt-1">
                  <button
                    type="button"
                    disabled={busy}
                    aria-expanded={showBillingOverride}
                    onClick={() => {
                      setShowBillingOverride((open) => !open);
                      setValidationError(null);
                    }}
                    className="inline-flex items-center gap-1 text-xs font-medium text-zinc-700 hover:text-zinc-900 disabled:opacity-50"
                  >
                    <Icon name="chevron" size={12} className={`transition-transform ${showBillingOverride ? "rotate-90" : ""}`} />
                    Bill queries to a different project
                  </button>
                  {showBillingOverride && (
                    <div className="mt-2 flex flex-col gap-1">
                      <label htmlFor="bq-billing-project" className="text-[11px] font-medium text-zinc-600">
                        Billing project ID (optional)
                      </label>
                      <input
                        id="bq-billing-project"
                        disabled={busy}
                        value={billingProjectId}
                        onChange={(e) => {
                          setBillingProjectId(e.target.value);
                          setValidationError(null);
                        }}
                        placeholder="Defaults to the table's own project"
                        className="h-8 rounded-md border border-zinc-200 px-2.5 font-mono text-xs text-zinc-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 disabled:bg-zinc-50"
                      />
                      <span className="text-[11px] text-zinc-500">
                        Useful for public datasets (like <code className="font-mono">bigquery-public-data</code>) or dedicated BI projects.
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {formError && (
                <Notice tone="error" size="md">
                  {formError}
                </Notice>
              )}
            </>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-zinc-100 bg-zinc-50 px-5 py-3">
          <Button type="button" variant="secondary" size="lg" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          {hasBigQueryAccess && (
            <Button
              type="submit"
              variant="primary"
              size="lg"
              className="whitespace-nowrap"
              disabled={!canSubmit}
              aria-busy={submitAction.running || undefined}
            >
              {submitAction.running ? (
                <>
                  <Spinner size={12} className="shrink-0" /> Connecting…
                </>
              ) : (
                "Connect table"
              )}
            </Button>
          )}
        </div>
      </form>
    </ModalShell>
  );
}
