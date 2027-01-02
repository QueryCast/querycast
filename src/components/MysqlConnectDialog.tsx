import { useState } from "react";
import { MYSQL_PORT } from "../data/mysql";
import type { LiveTableRef } from "../document/types";
import { DatabaseLoginFields, isLoginComplete, loginDraft, readLogin, type SavedLogin } from "./DatabaseLoginFields";
import { ConnectionForm, LiveConnectDialog, type ConnectionFormProps, type ConnectionUi } from "./LiveConnectDialog";
import { Notice } from "./ui/Notice";

const MYSQL: ConnectionUi<SavedLogin> = {
  kind: "mysql",
  name: "MySQL",
  read: (raw) => readLogin(raw, MYSQL_PORT),
  Form: MysqlForm,
};

export function MysqlConnectDialog({ onClose, rebind }: { onClose: () => void; rebind?: { dataSourceId: string; table: LiveTableRef } }) {
  return <LiveConnectDialog ui={MYSQL} onClose={onClose} rebind={rebind} />;
}

function MysqlForm(props: ConnectionFormProps<SavedLogin>) {
  const saved = props.editing?.details;
  const [login, setLogin] = useState(() => loginDraft(saved, MYSQL_PORT));

  return (
    <ConnectionForm
      {...props}
      source={MYSQL}
      request={{ ...login, port: Number(login.port) }}
      ready={isLoginComplete(login)}
      notice={
        <Notice tone="info" size="md" data-testid="mysql-owner-notice">
          <span className="font-semibold text-zinc-900">Every viewer sees what this database user can read.</span> Use a user that can
          only read the tables you want to chart. QueryCast only runs read-only queries, and keeps the password encrypted on the server.
        </Notice>
      }
    >
      {(saving) => <DatabaseLoginFields idPrefix="mysql" login={login} onChange={setLogin} keepsPassword={saved !== undefined} disabled={saving} />}
    </ConnectionForm>
  );
}
