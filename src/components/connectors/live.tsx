import type { ComponentType } from "react";
import type { FailureViewer, LiveBindingFailure, LiveBindingState } from "../../app/liveBindings";
import { reconnectBigQuerySource } from "../../data/actions";
import { readBigQueryDetails } from "../../data/bigquery";
import { liveRelationPath } from "../../data/liveSources";
import { isCredentialReason } from "../../data/refreshRules";
import { isLiveSource, type DataSource, type LiveSourceKind } from "../../document/types";
import { bigQueryTablePath } from "../../query/liveProtocol";
import { BigQuerySettings } from "../datasource/BigQuerySettings";
import { ClickHouseConnectDialog } from "../ClickHouseConnectDialog";
import { MysqlConnectDialog } from "../MysqlConnectDialog";
import { SqlserverConnectDialog } from "../SqlserverConnectDialog";
import { PostgresConnectDialog } from "../PostgresConnectDialog";
import type { IconName } from "../ui/Icon";

/** What the editor shows about one kind of live source. The settings panel, sidebar and preview are shared. */
export type LiveSourceUi = {
  kind: LiveSourceKind;
  name: string;
  /** Beside the source's name in the sidebar. */
  badge: string;
  icon: IconName;
  /** Where the rows live, as its editors know it. */
  path: (ds: DataSource) => string;
  tag: (ds: DataSource, binding: LiveBindingState | undefined) => { text: string; title?: string } | null;
  /** Whose access every viewer reads with, after "your" or "Ada's". */
  credential: string;
  failureText: (failure: LiveBindingFailure, viewer: FailureViewer) => string;
  unboundText: string;
  /** `fixesOwn`: connecting again also fixes a failure on the person's own connection. */
  reconnect: { label: string; fixesOwn: boolean } & (
    | { kind: "action"; run: (dataSourceId: string) => Promise<{ ok: true } | { ok: false; error: string } | null> }
    | { kind: "dialog"; Dialog: ComponentType<{ ds: DataSource; onClose: () => void }> }
  );
  /** Settings only this kind has, beside data freshness. */
  Settings?: ComponentType<{ ds: DataSource; binding: LiveBindingState }>;
};

const BIGQUERY_FAILURES: Partial<Record<LiveBindingFailure["reason"], string>> = {
  no_access: "The connected Google account can't read this table any more",
  not_found: "This BigQuery table or view can't be found any more",
  account_replaced: "The Google account that connected this table was replaced",
};

export function bigQueryFailureText({ reason }: LiveBindingFailure, viewer: FailureViewer): string {
  if (reason === "not_editor") {
    return "The Google account that connected this table can't edit this report any more. Reconnect it with your own Google account to run queries.";
  }
  const text = isCredentialReason(reason) ? "Google connection expired" : (BIGQUERY_FAILURES[reason] ?? "This BigQuery table can't be queried");
  return viewer.ownConnection ? `${text}. Reconnect it to run queries.` : `${text} · Ask ${viewer.owner ?? "the connection's owner"} to reconnect it`;
}

/** For a source on a saved connection with a database user's login. */
const DATABASE_FAILURES: Partial<Record<LiveBindingFailure["reason"], string>> = {
  no_access: "The connected database user can't read this table any more",
  not_found: "This table or view can't be found any more",
};

function databaseFailureText({ reason }: LiveBindingFailure, viewer: FailureViewer): string {
  if (reason === "not_editor") {
    return "The person who connected this table can't edit this report any more. Connect it again with your own connection to run queries.";
  }
  const text = DATABASE_FAILURES[reason] ?? "This table can't be queried";
  return viewer.ownConnection ? `${text}. Check the connection, then choose Refresh now.` : `${text} · Ask ${viewer.owner ?? "the connection's owner"} to fix it`;
}

const connectionTag: LiveSourceUi["tag"] = (_ds, binding) =>
  typeof binding?.details.connection === "string" ? { text: binding.details.connection, title: "Connection" } : null;

const LIVE_SOURCES: Record<LiveSourceKind, LiveSourceUi> = {
  bigquery: {
    kind: "bigquery",
    name: "BigQuery",
    badge: "BQ",
    icon: "layers",
    path: (ds) => (ds.bigquery ? bigQueryTablePath(ds.bigquery) : ds.name),
    tag: (ds, binding) => {
      const location = (binding && readBigQueryDetails(binding.details).location) ?? ds.bigquery?.location;
      return location ? { text: location } : null;
    },
    credential: "Google account",
    failureText: bigQueryFailureText,
    unboundText: "This BigQuery source isn't connected on the server yet. Click Reconnect to bind it to your Google account.",
    reconnect: { kind: "action", label: "Reconnect", fixesOwn: true, run: reconnectBigQuerySource },
    Settings: BigQuerySettings,
  },
  postgres: {
    kind: "postgres",
    name: "PostgreSQL",
    badge: "PG",
    icon: "server",
    path: (ds) => (ds.postgres ? `${ds.postgres.schema}.${ds.postgres.table}` : ds.name),
    tag: connectionTag,
    credential: "database user",
    failureText: databaseFailureText,
    unboundText: "This table isn't connected on the server. Connect it again with one of your connections.",
    reconnect: {
      kind: "dialog",
      label: "Connect again",
      fixesOwn: false,
      Dialog: ({ ds, onClose }) => <PostgresConnectDialog onClose={onClose} {...(ds.postgres && { rebind: { dataSourceId: ds.id, table: ds.postgres } })} />,
    },
  },
  clickhouse: {
    kind: "clickhouse",
    name: "ClickHouse",
    badge: "CH",
    icon: "server",
    path: (ds) => (ds.liveTable ? `${ds.liveTable.schema}.${ds.liveTable.table}` : ds.name),
    tag: connectionTag,
    credential: "database user",
    failureText: databaseFailureText,
    unboundText: "This table isn't connected on the server. Connect it again with one of your connections.",
    reconnect: {
      kind: "dialog",
      label: "Connect again",
      fixesOwn: false,
      Dialog: ({ ds, onClose }) => <ClickHouseConnectDialog onClose={onClose} {...(ds.liveTable && { rebind: { dataSourceId: ds.id, table: ds.liveTable } })} />,
    },
  },
  mysql: {
    kind: "mysql",
    name: "MySQL",
    badge: "MY",
    icon: "server",
    path: (ds) => (ds.liveTable ? liveRelationPath({ schema: ds.liveTable.schema, name: ds.liveTable.table }) : ds.name),
    tag: connectionTag,
    credential: "database user",
    failureText: databaseFailureText,
    unboundText: "This table isn't connected on the server. Connect it again with one of your connections.",
    reconnect: {
      kind: "dialog",
      label: "Connect again",
      fixesOwn: false,
      Dialog: ({ ds, onClose }) => <MysqlConnectDialog onClose={onClose} {...(ds.liveTable && { rebind: { dataSourceId: ds.id, table: ds.liveTable } })} />,
    },
  },
  sqlserver: {
    kind: "sqlserver",
    name: "SQL Server",
    badge: "MS",
    icon: "server",
    path: (ds) => (ds.liveTable ? liveRelationPath({ schema: ds.liveTable.schema, name: ds.liveTable.table }) : ds.name),
    tag: (_ds, binding) => (typeof binding?.details.connection === "string" ? { text: binding.details.connection, title: "Connection" } : null),
    credential: "database user",
    failureText: databaseFailureText,
    unboundText: "This table isn't connected on the server. Connect it again with one of your connections.",
    reconnect: {
      kind: "dialog",
      label: "Connect again",
      fixesOwn: false,
      Dialog: ({ ds, onClose }) => <SqlserverConnectDialog onClose={onClose} {...(ds.liveTable && { rebind: { dataSourceId: ds.id, table: ds.liveTable } })} />,
    },
  },
};

export const liveSourceUi = (ds: DataSource): LiveSourceUi | undefined => (isLiveSource(ds) ? LIVE_SOURCES[ds.kind as LiveSourceKind] : undefined);
