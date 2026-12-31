import { useState } from "react";
import { isUnencryptedUrl, type ClickHouseConnectionInput } from "../data/clickhouse";
import type { LiveTableRef } from "../document/types";
import { CONNECTION_INPUT, ConnectionField, ConnectionForm, LiveConnectDialog, type ConnectionFormProps, type ConnectionUi } from "./LiveConnectDialog";
import { Notice } from "./ui/Notice";

type ClickHouseDetails = Omit<ClickHouseConnectionInput, "password">;

const CLICKHOUSE: ConnectionUi<ClickHouseDetails> = {
  kind: "clickhouse",
  name: "ClickHouse",
  read: (raw) => ({ url: String(raw.url ?? ""), database: String(raw.database ?? ""), user: String(raw.user ?? "") }),
  Form: ClickHouseForm,
};

export function ClickHouseConnectDialog({ onClose, rebind }: { onClose: () => void; rebind?: { dataSourceId: string; table: LiveTableRef } }) {
  return <LiveConnectDialog ui={CLICKHOUSE} onClose={onClose} rebind={rebind} />;
}

function ClickHouseForm(props: ConnectionFormProps<ClickHouseDetails>) {
  const saved = props.editing?.details;
  const [url, setUrl] = useState(saved?.url ?? "");
  const [database, setDatabase] = useState(saved?.database ?? "default");
  const [user, setUser] = useState(saved?.user ?? "");
  const [password, setPassword] = useState("");

  return (
    <ConnectionForm
      {...props}
      source={CLICKHOUSE}
      // A blank password on an edit keeps the stored one.
      request={{ url, database, user, password }}
      ready={Boolean(url.trim() && database.trim() && user.trim())}
      notice={
        <Notice tone="info" size="md" data-testid="clickhouse-owner-notice">
          <span className="font-semibold text-foreground">Every viewer sees what this database user can read.</span> Use a user that can
          only read the tables you want to chart. QueryCast only runs read-only queries, and keeps the password encrypted on the server.
        </Notice>
      }
    >
      {(saving) => (
        <>
          <ConnectionField id="ch-url" label="URL">
            <input id="ch-url" autoFocus disabled={saving} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://clickhouse.example.com:8443" autoComplete="off" spellCheck={false} className={CONNECTION_INPUT} />
          </ConnectionField>
          {isUnencryptedUrl(url) && (
            <Notice tone="warning" size="md">
              http:// sends the password and the data unencrypted. Use it only on a network you trust.
            </Notice>
          )}
          <ConnectionField id="ch-database" label="Database">
            <input id="ch-database" disabled={saving} value={database} onChange={(e) => setDatabase(e.target.value)} autoComplete="off" spellCheck={false} className={CONNECTION_INPUT} />
          </ConnectionField>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <ConnectionField id="ch-user" label="User">
              <input id="ch-user" disabled={saving} value={user} onChange={(e) => setUser(e.target.value)} placeholder="report_reader" autoComplete="off" spellCheck={false} className={CONNECTION_INPUT} />
            </ConnectionField>
            <ConnectionField id="ch-password" label="Password">
              <input
                id="ch-password"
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
        </>
      )}
    </ConnectionForm>
  );
}
