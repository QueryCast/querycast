import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "./db";
import { DEFAULT_WORKSPACE_ID } from "./db/schema";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("querycast migrate", () => {
  it("applies pending migrations on SQLite and exits 0, then no-ops on re-run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "querycast-migrate-"));
    dirs.push(dir);
    const dataDir = join(dir, "data");

    const first = await runCli(["migrate", "--data-dir", dataDir]);
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toContain("001_library");
    expect(existsSync(join(dataDir, "querycast.db"))).toBe(true);

    const database = await openDatabase({ kind: "sqlite", path: join(dataDir, "querycast.db") }, { migrate: false });
    try {
      const workspaces = await database.db.selectFrom("workspaces").select("id").execute();
      expect(workspaces.map((w) => w.id)).toEqual([DEFAULT_WORKSPACE_ID]);
    } finally {
      await database.close();
    }

    const second = await runCli(["migrate", "--data-dir", dataDir]);
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toMatch(/up to date/i);
  });

  it("shows help and exits 0 for migrate --help", async () => {
    const res = await runCli(["migrate", "--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("migrate");
  });

  it("exits 2 on unknown flags", async () => {
    const res = await runCli(["migrate", "--nope"]);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("--nope");
  });

  it("works when sign-in is turned on in the environment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "querycast-migrate-"));
    dirs.push(dir);
    const res = await runCli(["migrate", "--data-dir", join(dir, "data")], { QUERYCAST_AUTH: "accounts", QUERYCAST_BASE_URL: "https://studio.example.com" });
    expect(res.exitCode).toBe(0);
  });

  it("exits 1 when the Postgres database cannot be reached", async () => {
    const res = await runCli(["migrate", "--database-url", "postgres://querycast:querycast@127.0.0.1:1/nope"]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr.length).toBeGreaterThan(0);
  });

  const postgresUrl = process.env.TEST_DATABASE_URL?.trim() || null;
  it.skipIf(!postgresUrl)("applies migrations against Postgres from DATABASE_URL and QUERYCAST_DATABASE_URL", async () => {
    const first = await runCli(["migrate"], { DATABASE_URL: postgresUrl! });
    expect(first.exitCode).toBe(0);

    const second = await runCli(["migrate"], { QUERYCAST_DATABASE_URL: postgresUrl! });
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toMatch(/up to date/i);
  });
});
