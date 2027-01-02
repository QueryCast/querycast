import type { DataSource } from "../document/types";

/** A workspace's data, as the Data page and "Add data" list it. */
export type SavedSourceView = {
  id: string;
  name: string;
  /** The id it has in every report that uses it. */
  dataSourceId: string;
  kind: DataSource["kind"];
  fileName: string;
  description?: string;
  rowCount?: number;
  fields: number;
  updatedAt: string;
  /** `everyone`: nothing to share. Otherwise it runs on its owner's account, and they decide. */
  access: "everyone" | "shared" | "private";
  /** False for one someone else connected: only they can share or delete it. */
  mine: boolean;
  owner?: string;
  reports: { id: string; name: string }[];
};

/** `used`: for each of the report's own data source ids that is saved, the saved source's id. */
export type SavedSourcesInReport = { available: SavedSourceView[]; used: Record<string, string> };
