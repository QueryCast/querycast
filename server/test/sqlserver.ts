/** A real SQL Server for tests: `TEST_SQLSERVER_URL=mssql://sa:password@127.0.0.1:1433/tempdb`. */
import { Connection, Request } from "tedious";
import type { DatabaseLogin } from "../../src/data/databaseLogin";

export const testSqlserverUrl = (): string | null => process.env.TEST_SQLSERVER_URL || null;

export function testSqlserverLogin(): DatabaseLogin {
  const url = new URL(testSqlserverUrl()!);
  return {
    host: url.hostname,
    port: Number(url.port || 1433),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    sslmode: "require",
  };
}

/** Runs statements outside QueryCast's own client, which only reads. Gives the rows of the last. */
export async function sqlserverAdmin(statements: string[]): Promise<unknown[][]> {
  const { host, port, database, user, password } = testSqlserverLogin();
  const connection = new Connection({
    server: host,
    authentication: { type: "default", options: { userName: user, password } },
    options: { port, database, encrypt: true, trustServerCertificate: true },
  });
  connection.on("error", () => undefined);
  await new Promise<void>((resolve, reject) => connection.connect((error) => (error ? reject(error) : resolve())));
  try {
    let rows: unknown[][] = [];
    for (const sql of statements) {
      rows = [];
      await new Promise<void>((resolve, reject) => {
        const request = new Request(sql, (error) => (error ? reject(error) : resolve()));
        request.on("row", (row: { value: unknown }[]) => rows.push(row.map((cell) => cell.value)));
        connection.execSqlBatch(request);
      });
    }
    return rows;
  } finally {
    connection.close();
  }
}
