import { useRef, useState } from "react";
import { cn } from "cn";
import { POSTGRES_PORT } from "../data/postgres";
import type { PostgresTableRef } from "../document/types";
import { DatabaseLoginFields, isLoginComplete, loginDraft, readLogin, type SavedLogin } from "./DatabaseLoginFields";
import { CONNECTION_INPUT, ConnectionField, ConnectionForm, LiveConnectDialog, type ConnectionFormProps, type ConnectionUi } from "./LiveConnectDialog";
import { Notice } from "./ui/Notice";

type PostgresDetails = SavedLogin & { hasCaCert: boolean };

/** Leaves the certificate on the server as it is; the browser never receives it. */
const KEEP_SAVED = null;
type CaCert = string | typeof KEEP_SAVED;

const LINK_BUTTON = "text-xs font-medium text-indigo-600 hover:text-indigo-700 disabled:opacity-50";

const POSTGRES: ConnectionUi<PostgresDetails> = {
  kind: "postgres",
  name: "PostgreSQL",
  read: (raw) => ({ ...readLogin(raw, POSTGRES_PORT), hasCaCert: raw.hasCaCert === true }),
  Form: PostgresForm,
};

export function PostgresConnectDialog({ onClose, rebind }: { onClose: () => void; rebind?: { dataSourceId: string; table: PostgresTableRef } }) {
  return <LiveConnectDialog ui={POSTGRES} onClose={onClose} rebind={rebind} />;
}

function PostgresForm(props: ConnectionFormProps<PostgresDetails>) {
  const saved = props.editing?.details;
  const [useUrl, setUseUrl] = useState(false);
  const [url, setUrl] = useState("");
  const [login, setLogin] = useState(() => loginDraft(saved, POSTGRES_PORT));
  const [caCert, setCaCert] = useState<CaCert>(saved?.hasCaCert ? KEEP_SAVED : "");
  const caCertRequest = { ...(caCert !== KEEP_SAVED && { caCert: caCert.trim() }) };
  const caCertField = (saving: boolean) => <CaCertField value={caCert} hasSaved={saved?.hasCaCert ?? false} disabled={saving} onChange={setCaCert} />;

  return (
    <ConnectionForm
      {...props}
      source={POSTGRES}
      request={
        useUrl
          ? { url, ...caCertRequest }
          : { ...login, port: Number(login.port), ...((login.sslmode === "verify-full" || !caCert) && caCertRequest) }
      }
      ready={useUrl ? Boolean(url.trim()) : isLoginComplete(login)}
      notice={
        <Notice tone="info" size="md" data-testid="postgres-owner-notice">
          <span className="font-semibold text-zinc-900">Every viewer sees what this database user can read.</span> Use a user that can
          only read the tables you want to chart. QueryCast only runs read-only queries, and keeps the password encrypted on the server.
        </Notice>
      }
      modeSwitch={(saving) => (
        <button
          type="button"
          disabled={saving}
          onClick={() => setUseUrl((v) => !v)}
          className={LINK_BUTTON}
        >
          {useUrl ? "Enter details separately" : "Paste a connection URL"}
        </button>
      )}
    >
      {(saving) =>
        useUrl ? (
          <>
            <ConnectionField id="pg-url" label="Connection URL">
              <input
                id="pg-url"
                autoFocus
                disabled={saving}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="postgres://user:password@host:5432/database"
                autoComplete="off"
                spellCheck={false}
                className={`${CONNECTION_INPUT} font-mono`}
              />
            </ConnectionField>
            {caCertField(saving)}
          </>
        ) : (
          <>
            <DatabaseLoginFields idPrefix="pg" login={login} onChange={setLogin} keepsPassword={saved !== undefined} disabled={saving} />
            {login.sslmode === "verify-full" && caCertField(saving)}
          </>
        )
      }
    </ConnectionForm>
  );
}

function CaCertField({ value, hasSaved, disabled, onChange }: { value: CaCert; hasSaved: boolean; disabled: boolean; onChange: (value: CaCert) => void }) {
  const [open, setOpen] = useState(hasSaved || value !== "");
  const file = useRef<HTMLInputElement>(null);
  const enter = (text: string) => onChange(text.trim() ? text : hasSaved ? KEEP_SAVED : "");

  if (!open) {
    return (
      <button type="button" disabled={disabled} onClick={() => setOpen(true)} className={`self-start ${LINK_BUTTON}`}>
        Add CA certificate
      </button>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor="pg-ca-cert" className="text-[11px] font-medium text-zinc-600">
          CA certificate
        </label>
        <div className="flex items-center gap-3">
          {hasSaved && !value && (
            <button type="button" disabled={disabled} onClick={() => onChange(value === KEEP_SAVED ? "" : KEEP_SAVED)} className={LINK_BUTTON}>
              {value === KEEP_SAVED ? "Remove" : "Keep saved"}
            </button>
          )}
          <button type="button" disabled={disabled} onClick={() => file.current?.click()} className={LINK_BUTTON}>
            Choose file
          </button>
        </div>
      </div>
      <input
        ref={file}
        type="file"
        accept=".pem,.crt,.cer"
        hidden
        aria-label="Choose CA certificate file"
        onChange={async (e) => {
          const chosen = e.target.files?.[0];
          e.target.value = "";
          if (chosen) enter(await chosen.text());
        }}
      />
      <textarea
        id="pg-ca-cert"
        disabled={disabled}
        value={value ?? ""}
        onChange={(e) => enter(e.target.value)}
        placeholder={value === KEEP_SAVED ? "Unchanged" : hasSaved ? "The saved certificate will be removed" : "-----BEGIN CERTIFICATE-----"}
        autoComplete="off"
        spellCheck={false}
        className={cn(CONNECTION_INPUT, "h-14 resize-none py-1.5 font-mono")}
      />
    </div>
  );
}
