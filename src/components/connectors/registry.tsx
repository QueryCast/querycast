import type { ComponentType } from "react";
import { FILE_FORMATS } from "../../data/fileFormats";
import type { DataSource, LiveSourceKind } from "../../document/types";
import { BigQueryConnectDialog } from "../BigQueryConnectDialog";
import { ClickHouseConnectDialog } from "../ClickHouseConnectDialog";
import { MysqlConnectDialog } from "../MysqlConnectDialog";
import { MotherduckConnectDialog } from "../MotherduckConnectDialog";
import { PostgresConnectDialog } from "../PostgresConnectDialog";
import type { IconName } from "../ui/Icon";
import { SampleDataDialog } from "./SampleDataDialog";
import { SheetConnectDialog } from "./SheetConnectDialog";

export type ConnectorCategory = "files" | "spreadsheets" | "databases" | "samples";

export const CATEGORIES: readonly { id: ConnectorCategory; label: string }[] = [
  { id: "files", label: "Files" },
  { id: "spreadsheets", label: "Spreadsheets" },
  { id: "databases", label: "Databases" },
  { id: "samples", label: "Samples" },
];

/** What this server can connect to: it offers live sources only once set up. */
export type ConnectorEnv = { offers: (kind: LiveSourceKind) => boolean };

export type Connector = {
  id: string;
  name: string;
  description: string;
  category: ConnectorCategory;
  icon: IconName;
  /** Live sources query the data where it lives; the tile says so. */
  live?: boolean;
  /** Extra words search matches. */
  keywords: string;
  /** Lower comes first in the empty state; connectors without one are only in the gallery. */
  featured?: number;
  /** Why this connector can't be added here, or null when it can. */
  unavailable: (env: ConnectorEnv) => string | null;
  /** The file picker opens straight from the click; anything else opens its own setup dialog. */
  start: { kind: "files" } | { kind: "dialog"; Dialog: ComponentType<{ onClose: () => void }> };
};

const NOT_SET_UP = "Not set up on this server";

/** Every way to add data. The empty state and the "Add data" gallery only render this list. */
export const CONNECTORS: readonly Connector[] = [
  {
    id: "files",
    name: "Files",
    description: FILE_FORMATS.map((f) => f.label).join(", "),
    category: "files",
    icon: "upload",
    keywords: ["file upload", ...FILE_FORMATS.flatMap((f) => [f.label, ...f.extensions.map((ext) => ext.slice(1))])].join(" "),
    featured: 1,
    unavailable: () => null,
    start: { kind: "files" },
  },
  {
    id: "google-sheets",
    name: "Google Sheets",
    description: "A tab from a shared or private sheet",
    category: "spreadsheets",
    icon: "table",
    keywords: "google sheet spreadsheet drive gsheet",
    featured: 2,
    unavailable: () => null,
    start: { kind: "dialog", Dialog: SheetConnectDialog },
  },
  {
    id: "postgres",
    name: "PostgreSQL",
    description: "Tables and views",
    category: "databases",
    icon: "server",
    live: true,
    keywords: "postgres postgresql sql database",
    featured: 3,
    unavailable: (env) => (env.offers("postgres") ? null : NOT_SET_UP),
    start: { kind: "dialog", Dialog: PostgresConnectDialog },
  },
  {
    id: "mysql",
    name: "MySQL",
    description: "Tables and views",
    category: "databases",
    icon: "server",
    live: true,
    keywords: "mysql sql database",
    unavailable: (env) => (env.offers("mysql") ? null : NOT_SET_UP),
    start: { kind: "dialog", Dialog: MysqlConnectDialog },
  },
  {
    id: "bigquery",
    name: "BigQuery",
    description: "Google Cloud tables and views",
    category: "databases",
    icon: "layers",
    live: true,
    keywords: "google cloud bigquery bq warehouse sql database",
    featured: 4,
    unavailable: (env) => (env.offers("bigquery") ? null : NOT_SET_UP),
    start: { kind: "dialog", Dialog: BigQueryConnectDialog },
  },
  {
    id: "clickhouse",
    name: "ClickHouse",
    description: "Tables and views",
    category: "databases",
    icon: "server",
    live: true,
    keywords: "clickhouse click house warehouse olap sql database",
    unavailable: (env) => (env.offers("clickhouse") ? null : NOT_SET_UP),
    start: { kind: "dialog", Dialog: ClickHouseConnectDialog },
  },
  {
    id: "motherduck",
    name: "MotherDuck",
    description: "Tables, views and shares",
    category: "databases",
    icon: "server",
    live: true,
    keywords: "motherduck duckdb md warehouse sql database",
    unavailable: (env) => (env.offers("motherduck") ? null : NOT_SET_UP),
    start: { kind: "dialog", Dialog: MotherduckConnectDialog },
  },
  {
    id: "sample",
    name: "Sample data",
    description: "A generated sales table to explore",
    category: "samples",
    icon: "sparkle",
    keywords: "sample demo example test generated sales",
    featured: 5,
    unavailable: () => null,
    start: { kind: "dialog", Dialog: SampleDataDialog },
  },
];

/** How a source of this kind was added. */
export const connectorOf = (kind: DataSource["kind"]): Connector => CONNECTORS.find((c) => c.id === (kind === "sheets" ? "google-sheets" : kind)) ?? CONNECTORS[0]!;

/** Data that is already here: a file shows as a table, not as something to upload. */
export const savedSourceIcon = (connector: Connector): IconName => (connector.id === "files" ? "table" : connector.icon);

/** The empty state shows this many connectors beside "All connectors". */
export const FEATURED_COUNT = 3;

export function featuredConnectors(all: readonly Connector[], env: ConnectorEnv): Connector[] {
  return all
    .filter((c) => c.featured !== undefined && c.unavailable(env) === null)
    .sort((a, b) => a.featured! - b.featured!)
    .slice(0, FEATURED_COUNT);
}

/** Connectors whose name, description, category or keywords contain every word of `query`, in list order. */
export function searchConnectors(all: readonly Connector[], query: string): Connector[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return all.filter((c) => {
    const category = CATEGORIES.find((cat) => cat.id === c.category)!.label;
    const text = `${c.name} ${c.description} ${category} ${c.keywords}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

export const FILE_PRIVACY_NOTE = "Files are stored on this server as a data snapshot.";
