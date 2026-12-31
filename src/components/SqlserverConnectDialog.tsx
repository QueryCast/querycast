import { useState } from "react";
import { SQLSERVER_PORT } from "../data/sqlserver";
import type { LiveTableRef } from "../document/types";
import { DatabaseLoginFields, isLoginComplete, loginDraft, readLogin, type SavedLogin } from "./DatabaseLoginFields";
import { ConnectionForm, LiveConnectDialog, type ConnectionFormProps, type ConnectionUi } from "./LiveConnectDialog";
import { Notice } from "./ui/Notice";

const SQLSERVER: ConnectionUi<SavedLogin> = {
  kind: "sqlserver",
  name: "SQL Server",
  read: (raw) => readLogin(raw, SQLSERVER_PORT),
  Form: SqlserverForm,
};

export function SqlserverConnectDialog({ onClose, rebind }: { onClose: () => void; rebind?: { dataSourceId: string; table: LiveTableRef } }) {
  return <LiveConnectDialog ui={SQLSERVER} onClose={onClose} rebind={rebind} />;
}

function SqlserverForm(props: ConnectionFormProps<SavedLogin>) {
  const saved = props.editing?.details;
  const [login, setLogin] = useState(() => loginDraft(saved, SQLSERVER_PORT));

  return (
    <ConnectionForm
      {...props}
      source={SQLSERVER}
      request={{ ...login, port: Number(login.port) }}
      ready={isLoginComplete(login)}
      notice={
        <Notice tone="info" size="md" data-testid="sqlserver-owner-notice">
          <span className="font-semibold text-zinc-900">Every viewer sees what this database user can read.</span> SQL Server
          can&apos;t hold a connection to reading only, so use a user that has just the <code>db_datareader</code> role, or less. QueryCast keeps the
          password encrypted on the server.
        </Notice>
      }
    >
      {(saving) => <DatabaseLoginFields idPrefix="sqlserver" login={login} onChange={setLogin} keepsPassword={saved !== undefined} disabled={saving} />}
    </ConnectionForm>
  );
}
