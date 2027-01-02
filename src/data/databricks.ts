/** Imported by the server too: no browser-only code. */

export type DatabricksConnectionInput = {
  /** A workspace's host name, such as `dbc-a1b2c3d4-e5f6.cloud.databricks.com`. */
  host: string;
  warehouseId: string;
  /** A service principal's OAuth client. */
  clientId: string;
  clientSecret: string;
};

export type DatabricksConnectionValidation = { ok: true; connection: DatabricksConnectionInput } | { ok: false; error: string };

/** Workspaces on AWS, Google Cloud and Azure. The secret is sent to this host, so nothing else may pass. */
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,2}(?:cloud\.databricks\.com|gcp\.databricks\.com|azuredatabricks\.net)$/;
const WAREHOUSE_ID_RE = /^[A-Za-z0-9]{1,64}$/;
const CLIENT_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CLIENT_SECRET_RE = /^[\x21-\x7e]{1,255}$/;

export function validateDatabricksConnection(raw: Partial<Record<keyof DatabricksConnectionInput, unknown>>): DatabricksConnectionValidation {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  // Databricks shows the workspace as a URL, and the warehouse as an ID or an HTTP path.
  const host = text(raw.host).toLowerCase().replace(/^https:\/\//, "").replace(/[/?#].*$/, "");
  const warehouseId = text(raw.warehouseId).replace(/^\/?sql\/1\.0\/warehouses\//, "");
  const clientId = text(raw.clientId);
  const clientSecret = text(raw.clientSecret);

  if (!host) return { ok: false, error: "Enter the workspace's host name." };
  if (!HOST_RE.test(host)) return { ok: false, error: "That isn't a Databricks workspace. Its host ends in cloud.databricks.com, azuredatabricks.net or gcp.databricks.com." };
  if (!WAREHOUSE_ID_RE.test(warehouseId)) return { ok: false, error: "Enter the SQL warehouse's ID, from its Overview or Connection details." };
  if (!CLIENT_ID_RE.test(clientId)) return { ok: false, error: "Enter the service principal's client ID (its application ID), such as 1a2b3c4d-1234-5678-9abc-1a2b3c4d5e6f." };
  if (!clientSecret) return { ok: false, error: "Enter the service principal's OAuth secret." };
  if (!CLIENT_SECRET_RE.test(clientSecret)) return { ok: false, error: "That doesn't look like an OAuth secret." };
  return { ok: true, connection: { host, warehouseId, clientId, clientSecret } };
}

/** What the connection list shows. Never the secret. */
export const databricksConnectionLabel = (c: Pick<DatabricksConnectionInput, "host" | "warehouseId">): string => `${c.host}/${c.warehouseId}`;
