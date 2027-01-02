import { ConnectionError } from "../live/connectionError";

/**
 * SQL Server has no read-only transaction and needs no `;` between statements, so `SELECT 1 DELETE t` is two. The
 * planner writes none of these words outside a quoted name or text; a statement that has one isn't the planner's.
 */
const FORBIDDEN = new Set(
  (
    "ADD ALTER BACKUP BEGIN BREAK BULK CHECKPOINT CLOSE COMMIT CREATE DBCC DEALLOCATE DECLARE DELETE DENY DISABLE DROP ENABLE EXEC EXECUTE " +
    "GOTO GRANT IF INSERT INTO KILL MERGE MOVE OPEN OPENDATASOURCE OPENQUERY OPENROWSET OPENXML PRINT RAISERROR READTEXT RECEIVE RECONFIGURE " +
    "RESTORE RETURN REVERT REVOKE ROLLBACK SAVE SEND SET SETUSER SHUTDOWN THROW TRUNCATE UPDATE UPDATETEXT USE WAITFOR WHILE WRITETEXT"
  ).split(" "),
);

/** Quoted text and names, comments, words, and the characters that mean something on their own. */
const TOKEN = /'(?:[^']|'')*'|\[(?:[^\]]|\]\])*\]|--|\/\*|[A-Za-z_@#][\w@#$]*|['"[\];]/g;

/** Throws for anything but the one SELECT, or WITH and SELECT, the planner writes. */
export function checkStatement(sql: string): void {
  let depth = 0;
  let selects = 0;
  let last = 0;
  let ok = /^(?:SELECT|WITH)\b/.test(sql);
  let united = false;
  for (const match of sql.matchAll(TOKEN)) {
    const token = match[0];
    for (const c of sql.slice(last, match.index)) depth += c === "(" ? 1 : c === ")" ? -1 : 0;
    last = match.index + token.length;
    if (depth < 0) ok = false;
    if (token.length > 1 && (token[0] === "'" || token[0] === "[")) continue;
    if (!/^\w/.test(token)) ok = false;
    const word = token.toUpperCase();
    if (FORBIDDEN.has(word)) ok = false;
    if (depth > 0) continue;
    // A second SELECT that no UNION ALL joins to the first is a second statement.
    if (word === "SELECT" && selects++ > 0 && !united) ok = false;
    united = word === "UNION" || (united && word === "ALL");
  }
  if (!ok || selects === 0) throw new ConnectionError("invalid_query", "Only queries QueryCast builds can run.");
}
