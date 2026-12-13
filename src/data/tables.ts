function safe(id: string): string {
  return id.replace(/[^a-zA-Z0-9_]/g, "_");
}

/** One column per field, named by `field.id`. Queries run against this table. */
export function tableFor(dataSourceId: string): string {
  return `ds_${safe(dataSourceId)}`;
}

/** All-varchar, kept so a type change only rebuilds the typed table. */
export function rawTableFor(dataSourceId: string): string {
  return `raw_${safe(dataSourceId)}`;
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
