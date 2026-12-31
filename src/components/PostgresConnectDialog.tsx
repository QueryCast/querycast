import { useRef, useState } from "react";
import { cn } from "cn";
import { DEFAULT_POSTGRES_SSL_MODE, POSTGRES_SSL_MODE_LABELS, POSTGRES_SSL_MODES, type PostgresConnectionInput, type PostgresSslMode } from "../data/postgres";
import type { PostgresTableRef } from "../document/types";
import { CONNECTION_INPUT, ConnectionField, ConnectionForm, LiveConnectDialog, type ConnectionFormProps, type ConnectionUi } from "./LiveConnectDialog";
import { Notice } from "./ui/Notice";
import { Select } from "./ui/Select";

type PostgresDetails = Omit<PostgresConnectionInput, "password" | "caCert"> & { hasCaCert: boolean };

/** Leaves the certificate on the server as it is; the browser never receives it. */
const KEEP_SAVED = null;
type CaCert = string | typeof KEEP_SAVED;

const LINK_BUTTON = "text-xs font-medium text-indigo-600 hover:text-indigo-700 disabled:opacity-50";

const SSL_OPTIONS = POSTGRES_SSL_MODES.map((mode) => ({ value: mode, label: POSTGRES_SSL_MODE_LABELS[mode] }));

const POSTGRES: ConnectionUi<PostgresDetails> = {
  kind: "postgres",
  name: "PostgreSQL",
  read: (raw) => ({
    host: String(raw.host ?? ""),
    port: typeof raw.port === "number" ? raw.port : 5432,
    database: String(raw.database ?? ""),
    user: String(raw.user ?? ""),
    sslmode: raw.sslmode === "disable" || raw.sslmode === "verify-full" ? raw.sslmode : "require",
    hasCaCert: raw.hasCaCert === true,
  }),
  Form: PostgresForm,
};

export function PostgresConnectDialog({ onClose, rebind }: { onClose: () => void; rebind?: { dataSourceId: string; table: PostgresTableRef } }) {
  return <LiveConnectDialog ui={POSTGRES} onClose={onClose} rebind={rebind} />;
}

function PostgresForm(props: ConnectionFormProps<PostgresDetails>) {
  const saved = props.editing?.details;
  const [useUrl, setUseUrl] = useState(false);
  const [url, setUrl] = useState("");
  const [host, setHost] = useState(saved?.host ?? "");
  const [port, setPort] = useState(String(saved?.port ?? 5432));
  const [database, setDatabase] = useState(saved?.database ?? "");
  const [user, setUser] = useState(saved?.user ?? "");
  const [password, setPassword] = useState("");
  const [sslmode, setSslmode] = useState<PostgresSslMode>(saved?.sslmode ?? DEFAULT_POSTGRES_SSL_MODE);
  const [caCert, setCaCert] = useState<CaCert>(saved?.hasCaCert ? KEEP_SAVED : "");
  const caCertRequest = { ...(caCert !== KEEP_SAVED && { caCert: caCert.trim() }) };
  const caCertField = (saving: boolean) => <CaCertField value={caCert} hasSaved={saved?.hasCaCert ?? false} disabled={saving} onChange={setCaCert} />;

  return (
    <ConnectionForm
      {...props}
      source={POSTGRES}
      // A blank password on an edit keeps the stored one.
      request={
        useUrl
          ? { url, ...caCertRequest }
          : { host, port: Number(port), database, user, password, sslmode, ...((sslmode === "verify-full" || !caCert) && caCertRequest) }
      }
      ready={useUrl ? Boolean(url.trim()) : Boolean(host.trim() && database.trim() && user.trim())}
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
            <div className="grid grid-cols-[1fr_6rem] gap-2">
              <ConnectionField id="pg-host" label="Host">
                <input id="pg-host" autoFocus disabled={saving} value={host} onChange={(e) => setHost(e.target.value)} placeholder="db.example.com" autoComplete="off" spellCheck={false} className={CONNECTION_INPUT} />
              </ConnectionField>
              <ConnectionField id="pg-port" label="Port">
                <input id="pg-port" disabled={saving} value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" className={`${CONNECTION_INPUT} tabular-nums`} />
              </ConnectionField>
            </div>
            <ConnectionField id="pg-database" label="Database">
              <input id="pg-database" disabled={saving} value={database} onChange={(e) => setDatabase(e.target.value)} placeholder="analytics" autoComplete="off" spellCheck={false} className={CONNECTION_INPUT} />
            </ConnectionField>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <ConnectionField id="pg-user" label="User">
                <input id="pg-user" disabled={saving} value={user} onChange={(e) => setUser(e.target.value)} placeholder="report_reader" autoComplete="off" spellCheck={false} className={CONNECTION_INPUT} />
              </ConnectionField>
              <ConnectionField id="pg-password" label="Password">
                <input
                  id="pg-password"
                  type="password"
                  disabled={saving}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={saved ? "Unchanged" : ""}
                  autoComplete="new-password"
                  className={CONNECTION_INPUT}
                />
              </ConnectionField>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-medium text-zinc-600">SSL</span>
              <Select ariaLabel="SSL" value={sslmode} options={SSL_OPTIONS} disabled={saving} onChange={setSslmode} className="w-44" />
            </div>
            {sslmode === "verify-full" && caCertField(saving)}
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
