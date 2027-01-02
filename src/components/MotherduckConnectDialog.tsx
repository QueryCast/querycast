import { useState } from "react";
import { DEFAULT_MOTHERDUCK_NAME, type MotherduckConnectionInput } from "../data/motherduck";
import type { LiveTableRef } from "../document/types";
import { CONNECTION_INPUT, ConnectionField, ConnectionForm, LiveConnectDialog, type ConnectionFormProps, type ConnectionUi } from "./LiveConnectDialog";
import { Notice } from "./ui/Notice";

type MotherduckDetails = Pick<MotherduckConnectionInput, "host">;

const MOTHERDUCK: ConnectionUi<MotherduckDetails> = {
  kind: "motherduck",
  name: "MotherDuck",
  grantHint: "Attach the database or share to its MotherDuck account first: a read scaling token can't attach one itself.",
  read: (raw) => ({ host: String(raw.host ?? "") }),
  Form: MotherduckForm,
};

export function MotherduckConnectDialog({ onClose, rebind }: { onClose: () => void; rebind?: { dataSourceId: string; table: LiveTableRef } }) {
  return <LiveConnectDialog ui={MOTHERDUCK} onClose={onClose} rebind={rebind} />;
}

function MotherduckForm(props: ConnectionFormProps<MotherduckDetails>) {
  const saved = props.editing;
  const [name, setName] = useState(saved?.label ?? DEFAULT_MOTHERDUCK_NAME);
  const [host, setHost] = useState(saved?.details.host ?? "");
  const [token, setToken] = useState("");

  return (
    <ConnectionForm
      {...props}
      // Only MotherDuck's own hosts are taken, so the server's rule on private addresses isn't news here.
      privateNetworks="allow"
      source={MOTHERDUCK}
      // A blank token on an edit keeps the stored one.
      request={{ name, host, token }}
      ready={Boolean(host.trim() && (saved || token.trim()))}
      notice={
        <Notice tone="info" size="md">
          <span className="font-semibold text-zinc-900">Every viewer sees what this token can read.</span> Use a read scaling token: it
          can't change your data. QueryCast only runs read-only queries, and keeps the token encrypted on the server.
        </Notice>
      }
    >
      {(saving) => (
        <>
          <ConnectionField id="md-host" label="Postgres host">
            <input id="md-host" autoFocus disabled={saving} value={host} onChange={(e) => setHost(e.target.value)} placeholder="pg.us-east-1-aws.motherduck.com" autoComplete="off" spellCheck={false} aria-describedby="md-host-hint" className={CONNECTION_INPUT} />
            <p id="md-host-hint" className="text-[11px] text-zinc-500">
              In MotherDuck, under{" "}
              <a href="https://app.motherduck.com/settings/postgres" target="_blank" rel="noreferrer" className="font-medium text-indigo-600 hover:text-indigo-700">
                Settings, Postgres
              </a>
              .
            </p>
          </ConnectionField>
          <ConnectionField id="md-token" label="Access token">
            <input
              id="md-token"
              type="password"
              disabled={saving}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={saved ? "Unchanged" : ""}
              autoComplete="new-password"
              className={CONNECTION_INPUT}
            />
          </ConnectionField>
          <ConnectionField id="md-name" label="Name">
            <input id="md-name" disabled={saving} value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoComplete="off" className={CONNECTION_INPUT} />
          </ConnectionField>
        </>
      )}
    </ConnectionForm>
  );
}
