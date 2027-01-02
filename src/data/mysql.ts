/** Imported by the server too: no browser-only code. */
import { databaseLoginLabel, validateDatabaseLogin } from "./databaseLogin";

export const MYSQL_PORT = 3306;

export const validateMysqlLogin = (raw: Parameters<typeof validateDatabaseLogin>[0]) => validateDatabaseLogin(raw, MYSQL_PORT);

export const mysqlConnectionLabel = (c: Parameters<typeof databaseLoginLabel>[0]) => databaseLoginLabel(c, MYSQL_PORT);

/** MySQL's own limit is 64 characters. */
export const isMysqlIdentifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && [...value].length <= 64 && !value.includes("\0");
