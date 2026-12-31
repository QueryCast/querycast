/** Imported by the server too: no browser-only code. */
import { databaseLoginLabel, validateDatabaseLogin } from "./databaseLogin";

export const SQLSERVER_PORT = 1433;

export const validateSqlserverLogin = (raw: Parameters<typeof validateDatabaseLogin>[0]) => validateDatabaseLogin(raw, SQLSERVER_PORT);

export const sqlserverConnectionLabel = (c: Parameters<typeof databaseLoginLabel>[0]) => databaseLoginLabel(c, SQLSERVER_PORT);

/** SQL Server's own limit is 128 characters. */
export const isSqlserverIdentifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128 && !value.includes("\0");
