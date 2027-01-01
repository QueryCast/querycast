/** A real MySQL server for tests: `TEST_MYSQL_URL=mysql://root:password@127.0.0.1:3306/querycast_test`. */
import mysql from "mysql2/promise";
import type { DatabaseLogin } from "../../src/data/databaseLogin";

export const testMysqlUrl = (): string | null => process.env.TEST_MYSQL_URL || null;

export function testMysqlLogin(): DatabaseLogin {
  const url = new URL(testMysqlUrl()!.replace(/^mysql:/, "http:"));
  return {
    host: url.hostname,
    port: Number(url.port || 3306),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    sslmode: "require",
  };
}

/** Runs setup statements outside QueryCast's own client, which only reads. */
export async function mysqlAdmin<T>(use: (connection: mysql.Connection) => Promise<T>): Promise<T> {
  const { sslmode: _sslmode, ...login } = testMysqlLogin();
  const connection = await mysql.createConnection({ ...login, charset: "utf8mb4_0900_ai_ci", timezone: "Z", ssl: { rejectUnauthorized: false } });
  try {
    await connection.query("SET time_zone = '+00:00'");
    return await use(connection);
  } finally {
    await connection.end();
  }
}
