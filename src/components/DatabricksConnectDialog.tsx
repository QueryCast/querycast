import { useState } from "react";
import type { DatabricksConnectionInput } from "../data/databricks";
import type { LiveTableRef } from "../document/types";
import { CONNECTION_INPUT, ConnectionField, ConnectionForm, LiveConnectDialog, type ConnectionFormProps, type ConnectionUi } from "./LiveConnectDialog";
import { Notice } from "./ui/Notice";

type DatabricksDetails = Omit<DatabricksConnectionInput, "clientSecret">;

const DATABRICKS: ConnectionUi<DatabricksDetails> = {
  kind: "databricks",
  name: "Databricks",
  read: (raw) => ({ host: String(raw.host ?? ""), warehouseId: String(raw.warehouseId ?? ""), clientId: String(raw.clientId ?? "") }),
  Form: DatabricksForm,
};

export function DatabricksConnectDialog({ onClose, rebind }: { onClose: () => void; rebind?: { dataSourceId: string; table: LiveTableRef } }) {
  return <LiveConnectDialog ui={DATABRICKS} onClose={onClose} rebind={rebind} />;
}

function DatabricksForm(props: ConnectionFormProps<DatabricksDetails>) {
  const saved = props.editing?.details;
  const [host, setHost] = useState(saved?.host ?? "");
  const [warehouseId, setWarehouseId] = useState(saved?.warehouseId ?? "");
  const [clientId, setClientId] = useState(saved?.clientId ?? "");
  const [clientSecret, setClientSecret] = useState("");

  return (
    <ConnectionForm
      {...props}
      source={DATABRICKS}
      // A blank secret on an edit keeps the stored one.
      request={{ host, warehouseId, clientId, clientSecret }}
      ready={Boolean(host.trim() && warehouseId.trim() && clientId.trim() && (saved || clientSecret.trim()))}
      notice={
        <Notice tone="info" size="md" data-testid="databricks-owner-notice">
          <span className="font-semibold text-zinc-900">Every viewer sees what this service principal can read,</span> and their queries run on
          your SQL warehouse. Use one that can only read the tables you want to chart. QueryCast only runs read-only queries, and keeps the
          secret encrypted on the server.
        </Notice>
      }
    >
      {(saving) => (
        <>
          <ConnectionField id="dbx-host" label="Workspace host">
            <input id="dbx-host" autoFocus disabled={saving} value={host} onChange={(e) => setHost(e.target.value)} placeholder="dbc-a1b2c3d4-e5f6.cloud.databricks.com" autoComplete="off" spellCheck={false} className={CONNECTION_INPUT} />
          </ConnectionField>
          <ConnectionField id="dbx-warehouse" label="SQL warehouse ID">
            <input id="dbx-warehouse" disabled={saving} value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} placeholder="1234567890abcdef" autoComplete="off" spellCheck={false} className={CONNECTION_INPUT} />
          </ConnectionField>
          <ConnectionField id="dbx-client-id" label="Service principal client ID">
            <input id="dbx-client-id" disabled={saving} value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" spellCheck={false} className={CONNECTION_INPUT} />
          </ConnectionField>
          <ConnectionField id="dbx-client-secret" label="OAuth secret">
            <input
              id="dbx-client-secret"
              type="password"
              disabled={saving}
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder={saved ? "Unchanged" : ""}
              autoComplete="new-password"
              className={CONNECTION_INPUT}
            />
          </ConnectionField>
        </>
      )}
    </ConnectionForm>
  );
}
