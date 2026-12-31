import { type AddressInfo, createServer, type Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { createPostgresPools } from "./client";

describe("PostgreSQL connections", () => {
  it("send a blank password as blank, never this server's own PGPASSWORD", async () => {
    let sent: string | null = null;
    const listener = createServer((socket) => {
      let started = false;
      socket.on("data", (chunk: Buffer) => {
        if (!started) {
          started = true;
          socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3])); // AuthenticationCleartextPassword
          return;
        }
        if (chunk[0] === 0x70) sent = chunk.subarray(5, chunk.readInt32BE(1)).toString();
        socket.destroy();
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const previous = process.env.PGPASSWORD;
    process.env.PGPASSWORD = "the-servers-own-secret";
    const pools = createPostgresPools({ privateNetworks: "allow" });
    try {
      const port = (listener.address() as AddressInfo).port;
      const connection = { host: "127.0.0.1", port, database: "d", user: "u", password: "", sslmode: "disable" as const };
      await pools.run("k", connection, "SELECT 1").result.catch(() => undefined);
      expect(sent).toBe("");
    } finally {
      if (previous === undefined) delete process.env.PGPASSWORD;
      else process.env.PGPASSWORD = previous;
      await pools.close();
      listener.close();
    }
  });

  it("finish replacing a pool when the statements queued on it can't connect", async () => {
    const held: Socket[] = [];
    let dropping = false;
    const listener = createServer((socket) => {
      if (dropping) socket.destroy();
      else held.push(socket);
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const pools = createPostgresPools({ privateNetworks: "allow" });
    try {
      const port = (listener.address() as AddressInfo).port;
      const connection = { host: "127.0.0.1", port, database: "d", user: "u", password: "p", sslmode: "disable" as const };
      const statements = Array.from({ length: 7 }, () => pools.run("k", connection, "SELECT 1").result.catch((error: unknown) => error));
      // A turn lets every statement reach the pool: five connect and two wait in its queue.
      await new Promise((resolve) => setImmediate(resolve));
      const replaced = pools.discard("k");
      dropping = true;
      for (const socket of held) socket.destroy();
      await replaced;
      expect(await Promise.all(statements)).toEqual(Array(7).fill(expect.objectContaining({ kind: "unreachable" })));
    } finally {
      await pools.close();
      listener.close();
    }
  });

  const message = (type: string, body: Buffer) => {
    const head = Buffer.alloc(5);
    head.write(type);
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };
  const EMPTY_ROW = message("D", Buffer.alloc(2));
  it.each([
    { flood: "large messages", first: Buffer.alloc(0), answer: message("N", Buffer.concat([Buffer.from("M"), Buffer.alloc(1_000_000, "x"), Buffer.alloc(2)])), most: 100_000_000 },
    // Each takes about 20 times its size in memory.
    { flood: "empty rows", first: message("T", Buffer.alloc(2)), answer: Buffer.concat(Array.from({ length: 1000 }, () => EMPTY_ROW)), most: 20_000_000 },
  ])("close on a server that answers without end, with $flood", async ({ first, answer, most }) => {
    let sent = 0;
    const listener = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => {
        socket.write(Buffer.concat([message("R", Buffer.alloc(4)), message("Z", Buffer.from("I"))]));
        socket.once("data", () => {
          socket.write(first);
          const flood = () => {
            while (!socket.destroyed) {
              sent += answer.length;
              if (!socket.write(answer)) break;
            }
          };
          socket.on("drain", flood);
          flood();
        });
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const pools = createPostgresPools({ privateNetworks: "allow" });
    try {
      const port = (listener.address() as AddressInfo).port;
      const connection = { host: "127.0.0.1", port, database: "d", user: "u", password: "p", sslmode: "disable" as const };
      await expect(pools.run("k", connection, "SELECT 1").result).rejects.toMatchObject({ kind: "too_large" });
      expect(sent).toBeLessThan(most);
    } finally {
      await pools.close();
      listener.close();
    }
  });

  it.each([
    { broken: "an error that has no end", answer: message("E", Buffer.from("SERROR")), detail: "ended early" },
    { broken: "a login method pg doesn't know", answer: message("R", Buffer.from([0, 0, 0, 99])), detail: "authenticationOk" },
  ])("can't freeze or end this server with $broken", async ({ answer, detail }) => {
    const listener = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => socket.write(answer));
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const pools = createPostgresPools({ privateNetworks: "allow" });
    try {
      const port = (listener.address() as AddressInfo).port;
      const connection = { host: "127.0.0.1", port, database: "d", user: "u", password: "p", sslmode: "disable" as const };
      await expect(pools.run("k", connection, "SELECT 1").result).rejects.toMatchObject({ detail: expect.stringContaining(detail) });
    } finally {
      await pools.close();
      listener.close();
    }
  });
});
