/** The ClickHouse in `TEST_CLICKHOUSE_URL` (`http://user:password@host:port`), whose user may create databases. Null when unset. */
import { validateClickHouseConnection, type ClickHouseConnectionInput } from "../../src/data/clickhouse";

export function testClickHouse(database: string): ClickHouseConnectionInput | null {
  const raw = process.env.TEST_CLICKHOUSE_URL;
  if (!raw) return null;
  const url = new URL(raw);
  const parsed = validateClickHouseConnection({ url: url.origin, database, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) });
  if (!parsed.ok) throw new Error(`TEST_CLICKHOUSE_URL: ${parsed.error}`);
  return parsed.connection;
}

/** Runs one statement outside QueryCast's own client, which only reads. */
export async function clickhouseAdmin({ url, user, password }: ClickHouseConnectionInput, sql: string): Promise<string> {
  const response = await fetch(`${url}/?date_time_input_format=best_effort`, { method: "POST", headers: { authorization: `Basic ${btoa(`${user}:${password}`)}` }, body: sql });
  const text = await response.text();
  if (!response.ok) throw new Error(text);
  return text;
}
