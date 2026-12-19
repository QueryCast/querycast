/**
 * Excel sheets are read in a process of their own: the reader is JavaScript over XML someone else wrote, so a hostile or
 * huge one could otherwise hold up or crash the whole server. It gets no environment, so no secrets either.
 */
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { WorkbookError, writeWorkbookSheetToCsv } from "../../src/data/xlsx";

export const READ_WORKBOOK_COMMAND = "read-workbook";
const TIMEOUT_MS = 60_000;
/** The child's exit code when what it printed is meant for the person who added the file. */
const UNREADABLE = 3;

/** The command the child runs. `args`: the workbook, where its CSV goes, the file's own name, and the sheet if one was picked. */
export async function runReadWorkbook([from, to, name, sheet]: readonly string[]): Promise<void> {
  try {
    const file = new File([await Bun.file(from!).arrayBuffer()], name!);
    const out = createWriteStream(to!);
    await writeWorkbookSheetToCsv(file, async (line) => {
      if (!out.write(line)) await once(out, "drain");
    }, sheet);
    out.end();
    await once(out, "finish");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(error instanceof WorkbookError ? UNREADABLE : 1);
  }
}

export async function convertWorkbook(from: string, to: string, { name, sheet }: { name: string; sheet?: string | undefined }): Promise<void> {
  // A compiled binary is its own entry point; its source files are inside it.
  const compiled = /^(?:\/\$bunfs|[A-Z]:[\\/]~BUN)/.test(import.meta.dir);
  const command = [process.execPath, ...(compiled ? [] : [join(import.meta.dir, "..", "main.ts")]), READ_WORKBOOK_COMMAND, from, to, name, ...(sheet === undefined ? [] : [sheet])];
  const child = Bun.spawn(command, { env: {}, stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: TIMEOUT_MS, killSignal: "SIGKILL" });
  const [code, message] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code === 0) return;
  if (code === UNREADABLE) throw new WorkbookError(message.trim());
  throw new WorkbookError("This workbook could not be read. Save the sheet as CSV, then add that file instead.");
}
