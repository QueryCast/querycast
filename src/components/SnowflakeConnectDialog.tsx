import { useState } from "react";
import type { SnowflakeConnectionInput } from "../data/snowflake";
import type { LiveTableRef } from "../document/types";
import { CONNECTION_INPUT, ConnectionField, ConnectionForm, LiveConnectDialog, type ConnectionFormProps, type ConnectionUi } from "./LiveConnectDialog";
import { Notice } from "./ui/Notice";

type SnowflakeDetails = Omit<SnowflakeConnectionInput, "privateKey">;

const SNOWFLAKE: ConnectionUi<SnowflakeDetails> = {
  kind: "snowflake",
  name: "Snowflake",
  read: (raw) => ({
    account: String(raw.account ?? ""),
    user: String(raw.user ?? ""),
    warehouse: String(raw.warehouse ?? ""),
    role: String(raw.role ?? ""),
    database: String(raw.database ?? ""),
  }),
  Form: SnowflakeForm,
};

export function SnowflakeConnectDialog({ onClose, rebind }: { onClose: () => void; rebind?: { dataSourceId: string; table: LiveTableRef } }) {
  return <LiveConnectDialog ui={SNOWFLAKE} onClose={onClose} rebind={rebind} />;
}

function SnowflakeForm(props: ConnectionFormProps<SnowflakeDetails>) {
  const saved = props.editing?.details;
  const [account, setAccount] = useState(saved?.account ?? "");
  const [user, setUser] = useState(saved?.user ?? "");
  const [privateKey, setPrivateKey] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [warehouse, setWarehouse] = useState(saved?.warehouse ?? "");
  const [role, setRole] = useState(saved?.role ?? "");
  const [database, setDatabase] = useState(saved?.database ?? "");
  const encrypted = /ENCRYPTED/.test(privateKey);
  const ready = [account, user, warehouse].every((part) => part.trim()) && Boolean(saved || privateKey.trim());

  return (
    <ConnectionForm
      {...props}
      source={SNOWFLAKE}
      // A blank key on an edit keeps the stored one.
      request={{ account, user, privateKey, ...(encrypted && { passphrase }), warehouse, role, database }}
      ready={ready}
      notice={
        <Notice tone="info" size="md" data-testid="snowflake-owner-notice">
          <span className="font-semibold text-zinc-900">Every viewer sees what this user can read, and charts use its warehouse&rsquo;s credits.</span> Use
          a role that can only read the tables you want to chart. QueryCast only runs read-only queries, and keeps the key encrypted on the
          server.
        </Notice>
      }
    >
      {(saving) => {
        const input = { disabled: saving, autoComplete: "off", spellCheck: false, className: CONNECTION_INPUT } as const;
        return (
          <>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <ConnectionField id="sf-account" label="Account identifier">
                <input id="sf-account" autoFocus {...input} value={account} onChange={(e) => setAccount(e.target.value)} placeholder="myorg-account123" />
              </ConnectionField>
              <ConnectionField id="sf-user" label="User">
                <input id="sf-user" {...input} value={user} onChange={(e) => setUser(e.target.value)} placeholder="QUERYCAST" />
              </ConnectionField>
            </div>
            <ConnectionField id="sf-key" label="Private key">
              <textarea
                id="sf-key"
                {...input}
                rows={3}
                value={privateKey}
                onChange={(e) => setPrivateKey(e.target.value)}
                placeholder={saved ? "Unchanged" : "-----BEGIN PRIVATE KEY-----"}
                className={`${CONNECTION_INPUT} h-auto resize-none py-1.5 font-mono`}
              />
            </ConnectionField>
            {encrypted && (
              <ConnectionField id="sf-passphrase" label="Key passphrase">
                <input id="sf-passphrase" type="password" {...input} autoComplete="new-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
              </ConnectionField>
            )}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <ConnectionField id="sf-warehouse" label="Warehouse">
                <input id="sf-warehouse" {...input} value={warehouse} onChange={(e) => setWarehouse(e.target.value)} placeholder="QUERYCAST_WH" />
              </ConnectionField>
              <ConnectionField id="sf-role" label="Role (optional)">
                <input id="sf-role" {...input} value={role} onChange={(e) => setRole(e.target.value)} placeholder="User's default" />
              </ConnectionField>
              <ConnectionField id="sf-database" label="Database (optional)">
                <input id="sf-database" {...input} value={database} onChange={(e) => setDatabase(e.target.value)} placeholder="All it can read" />
              </ConnectionField>
            </div>
          </>
        );
      }}
    </ConnectionForm>
  );
}
