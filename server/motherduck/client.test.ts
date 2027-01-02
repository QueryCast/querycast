import { afterEach, describe, expect, it } from "vitest";
import { FAKE_HOST, FAKE_TOKEN, message, startFakeMotherduck, type FakeMotherduck } from "../test/fakeMotherduck";
import { createMotherduckPools, type MotherduckPoolOptions, type MotherduckPools } from "./client";

const ENDLESS = "SELECT COUNT(*) FROM range(10000000) a, range(10000000) b WHERE a.range + b.range = 7";
const connection = { name: "Test", host: FAKE_HOST, token: FAKE_TOKEN };

const open: { fake: FakeMotherduck; pools: MotherduckPools }[] = [];
afterEach(async () => {
  for (const { fake, pools } of open.splice(0)) {
    await pools.close();
    await fake.close();
  }
});

async function start(server: Parameters<typeof startFakeMotherduck>[0] = {}, options: Partial<MotherduckPoolOptions> = {}) {
  const fake = await startFakeMotherduck(server);
  const pools = createMotherduckPools({ privateNetworks: "allow", port: fake.port, ca: fake.ca, resolve: async () => ["127.0.0.1"], ...options });
  open.push({ fake, pools });
  return { fake, pools };
}

describe("MotherDuck's endpoint", () => {
  it("gets the token over a verified connection only, and never repeats it in an error", async () => {
    const { fake, pools } = await start();
    await pools.run("k", connection, "SELECT 1").result;
    expect(fake.startups).toEqual([expect.objectContaining({ user: "postgres", database: "md:", options: "--session_name=querycast" })]);

    const refused = await pools.run("other", { ...connection, token: "wrong-secret" }, "SELECT 1").result.catch((error: unknown) => error);
    expect(refused).toMatchObject({ kind: "auth_failed" });
    expect(JSON.stringify([refused, (refused as Error).message])).not.toContain("wrong-secret");

    const impostor = await start({}, { ca: undefined });
    await expect(impostor.pools.run("k", connection, "SELECT 1").result).rejects.toMatchObject({ kind: "ssl" });
    expect(impostor.fake.startups).toEqual([]);
  });

  it("refuses a session outside UTC, whose dates would be wrong", async () => {
    const { fake, pools } = await start({ timeZone: "Europe/London" });
    await expect(pools.run("k", connection, "SELECT 1").result).rejects.toMatchObject({ detail: expect.stringContaining("+01") });
    expect(fake.statements.some((sql) => sql.includes("SELECT 1)"))).toBe(false);
  });

  it("is told to stop a statement past the time limit, and answers the next one", async () => {
    const { fake, pools } = await start({}, { stopMs: { statement: 50, grace: 60_000 } });
    await expect(pools.run("k", connection, ENDLESS).result).rejects.toMatchObject({ kind: "timeout", detail: expect.stringMatching(/interrupt/i) });
    expect(fake.cancels).toEqual([{ encrypted: true, known: true }]);
    expect((await pools.run("k", connection, "SELECT 1").result).rows).toEqual([[1]]);
  });

  it("is hung up on when it ignores a cancel", async () => {
    const { fake, pools } = await start({ ignoreCancels: true }, { stopMs: { statement: 60_000, grace: 50 } });
    const running = pools.run("k", connection, ENDLESS);
    const outcome = running.result.catch((error: unknown) => error);
    await fake.reached(ENDLESS);
    running.cancel();
    expect(await outcome).toMatchObject({ kind: "cancelled" });
  });

  it("can't freeze this server with an error that has no end", async () => {
    const { pools } = await start({
      answer(sql, socket) {
        if (sql.includes("unterminated")) return socket.write(message("E", Buffer.from("SERROR"))), true;
        return false;
      },
    });
    await expect(pools.run("k", connection, "SELECT 'unterminated'").result).rejects.toMatchObject({ detail: expect.stringContaining("ended early") });
    expect((await pools.run("k", connection, "SELECT 1").result).rows).toEqual([[1]]);
  });

  it("is hung up on when it answers without end", async () => {
    let sent = 0;
    const { pools } = await start({
      answer(sql, socket) {
        if (!sql.includes("flood")) return false;
        const chunk = message("N", Buffer.alloc(1_000_000, "x"), Buffer.alloc(2));
        const flood = () => {
          if (socket.destroyed) return;
          sent += chunk.length;
          socket.write(chunk, (error) => {
            if (!error && !socket.destroyed) setImmediate(flood);
          });
        };
        flood();
        return true;
      },
    });
    await expect(pools.run("k", connection, "SELECT 'flood'").result).rejects.toMatchObject({ kind: "too_large" });
    expect(sent).toBeLessThan(100_000_000);
  });
});
