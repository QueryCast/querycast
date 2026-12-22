import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseBackupArgs, runBackup } from "./backup";
import { embeddedAssets } from "./embedded-assets";
import { READ_WORKBOOK_COMMAND, runReadWorkbook } from "./duckdb/workbook";
import type { ExtensionsFactory } from "./extensions";
import { createLogger } from "./log";
import { runGc } from "./jobs/gc";
import { runMigrate } from "./migrate";
import { runRestore } from "./restore";
import type { UserCommand } from "./accounts";
import type { ReportCommand } from "./abuseCommands";
import { folderAssets } from "./routes/assets";
import { helpText, resolveSettings } from "./settings";

/** The `querycast` command. The hosted service runs it with its own `extensions`; `main.ts` runs it without. */
export async function runCli(rawArgs: readonly string[], options: { extensions?: ExtensionsFactory } = {}): Promise<void> {
  if (rawArgs[0] === READ_WORKBOOK_COMMAND) return runReadWorkbook(rawArgs.slice(1));
  const command =
    rawArgs[0] === "migrate"
      ? "migrate"
      : rawArgs[0] === "backup" || rawArgs[0] === "restore"
        ? rawArgs[0]
        : rawArgs[0] === "job" && rawArgs[1] === "gc"
          ? "gc"
          : rawArgs[0] === "user"
            ? "user"
            : rawArgs[0] === "report"
              ? "report"
              : "serve";
  let userCommand: UserCommand | null = null;
  let reportCommand: ReportCommand | null = null;
  let commandArgs =
    command === "gc" ? rawArgs.slice(2) : command === "migrate" || command === "backup" || command === "restore" ? rawArgs.slice(1) : rawArgs;
  // Better Auth adds ~150 ms to startup, so backup, restore, migrate and gc never load it.
  const accounts = command === "user" ? await import("./accounts") : null;
  if (accounts) {
    const parsed = accounts.parseUserCommand(rawArgs.slice(1));
    if ("error" in parsed) {
      console.error(parsed.error);
      process.exit(2);
    }
    userCommand = parsed.command;
    commandArgs = parsed.rest;
  }
  const abuse = command === "user" || command === "report" ? await import("./abuseCommands") : null;
  if (abuse && command === "report") {
    const parsed = abuse.parseReportCommand(rawArgs.slice(1));
    if ("error" in parsed) {
      console.error(parsed.error);
      process.exit(2);
    }
    reportCommand = parsed.command;
    commandArgs = parsed.rest;
  }

  if (command === "backup" || command === "restore") {
    const parsed = parseBackupArgs(command, commandArgs, process.env);
    if (!parsed.ok) {
      if (parsed.help) {
        console.log(helpText());
        process.exit(0);
      }
      for (const error of parsed.errors) console.error(error);
      process.exit(2);
    }
    const log = createLogger(parsed.settings.logLevel);
    try {
      if (command === "backup") await runBackup(parsed.settings, parsed.dir, log, undefined, { ...(options.extensions && { extensions: options.extensions }) });
      else await runRestore(parsed.settings, parsed.dir, { overwrite: parsed.overwrite, ...(options.extensions && { extensions: options.extensions }) }, log);
      process.exit(0);
    } catch (err) {
      log.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }

  const resolved = resolveSettings(commandArgs, process.env);
  if (!resolved.ok) {
    if (resolved.help) {
      console.log(helpText());
      process.exit(0);
    }
    for (const error of resolved.errors) console.error(error);
    process.exit(2);
  }

  const { settings, warnings } = resolved;
  const log = createLogger(settings.logLevel);

  if (command === "gc") {
    try { log.info(`GC deleted ${await runGc(settings)} blobs`); process.exit(0); }
    catch (err) { log.error(err instanceof Error ? err.message : String(err)); process.exit(1); }
  }

  if (accounts && userCommand) {
    try {
      console.log(await accounts.runUserCommand(settings, userCommand, { ...(options.extensions && { extensions: options.extensions }), log }));
      process.exit(0);
    } catch (err) {
      if (err instanceof accounts.AccountError || err instanceof abuse!.AbuseCommandError) console.error(err.message);
      else log.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }

  if (abuse && reportCommand) {
    try {
      console.log(await abuse.runReportCommand(settings, reportCommand));
      process.exit(0);
    } catch (err) {
      if (err instanceof abuse.AbuseCommandError) console.error(err.message);
      else log.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }

  if (command === "migrate") {
    try {
      await runMigrate(settings, log, undefined, { ...(options.extensions && { extensions: options.extensions }) });
      process.exit(0);
    } catch (err) {
      log.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  }

  for (const warning of warnings) log.warn(warning);

  const dist = join(import.meta.dir, "..", "dist");
  const assets = embeddedAssets ?? (existsSync(join(dist, "index.html")) ? folderAssets(dist) : null);

  try {
    const { startServer } = await import("./start");
    const running = await startServer(settings, log, assets, { ...(options.extensions && { extensions: options.extensions }) });
    let stopping = false;
    const shutdown = (signal: NodeJS.Signals) => {
      if (stopping) {
        log.warn(`Received ${signal} again, exiting immediately`);
        process.exit(128 + (signal === "SIGINT" ? 2 : 15));
      }
      stopping = true;
      log.info("Shutting down");
      void running.stop().finally(() => process.exit(0));
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
