import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { describe, expect, it } from "vitest";
import { createPostgresPools } from "./client";
import { readConnection } from "./connector";

/** A made-up authority, and the certificate and key it signed for db.example.com. They protect nothing, and last until 2126. */
const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIBjjCCATWgAwIBAgIUKvacXF+bk9Bmp6ghmIZMoFJKTPMwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRUXVlcnlDYXN0IHRlc3QgQ0EwIBcNMjYxMjMxMTMwMzA2WhgP
MjEyNjEyMDcxMzAzMDZaMBwxGjAYBgNVBAMMEVF1ZXJ5Q2FzdCB0ZXN0IENBMFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEzYe6Zo+W97U5LzxWWgYaCtwX+vb0rN34
McqgbGLkevjb7p5t45Qg6i1+tMRDcikgejxcHO221b0p3/aJGnByXKNTMFEwHQYD
VR0OBBYEFKUVhE9Np40ZwASG4enFnxg2UJiEMB8GA1UdIwQYMBaAFKUVhE9Np40Z
wASG4enFnxg2UJiEMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAwRAIg
Rjx1aDx3MELqMzUn/YhyZ2PShkANK5J0MAKVMXTVqmMCIGS+J7H4U0YZXHf1Mhgd
ljVWNxLm4xZSnpLGh2/n8COT
-----END CERTIFICATE-----`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBlTCCATygAwIBAgIUJPRBupqfZWcL5VDvH7Lz9yot1FMwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRUXVlcnlDYXN0IHRlc3QgQ0EwIBcNMjYxMjMxMTMwMzA2WhgP
MjEyNjEyMDcxMzAzMDZaMBkxFzAVBgNVBAMMDmRiLmV4YW1wbGUuY29tMFkwEwYH
KoZIzj0CAQYIKoZIzj0DAQcDQgAEEZp2bkMlUJyCseyLwgHU2Hrt4Wt3DTo4LJON
5DSyOuylsgAR8zH2s9Z3FgKm6eSTorXcwS8t5M3DjtVUhRMkmaNdMFswGQYDVR0R
BBIwEIIOZGIuZXhhbXBsZS5jb20wHQYDVR0OBBYEFMFM1UyBuWo9Z64uSzInUh64
gN+mMB8GA1UdIwQYMBaAFKUVhE9Np40ZwASG4enFnxg2UJiEMAoGCCqGSM49BAMC
A0cAMEQCIFDMmMY9c3byApOMW4aP8NMGp4IdPINa0dV1j4nb04FSAiBra+fXsdV4
ujiWQ7PrPNfexK5QrgoFLAFLJGZrclNn0A==
-----END CERTIFICATE-----`;
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg36GOJwyqefsClEtv
Rj6YBSx0uVs58MFYUBFM4WvFtdihRANCAAQRmnZuQyVQnIKx7IvCAdTYeu3ha3cN
Ojgsk43kNLI67KWyABHzMfaz1ncWAqbp5JOitdzBLy3kzcOO1VSFEySZ
-----END PRIVATE KEY-----`;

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

  it("verify a private authority's certificate with its CA certificate, and still check the host name", async () => {
    const secured = createTlsServer({ cert: TEST_CERT, key: TEST_KEY }, (socket) => {
      socket.on("error", () => undefined);
      // Only a client that accepted the certificate gets to log in.
      socket.once("data", () => socket.end(message("E", Buffer.from("SFATAL\0C28P01\0Mno\0\0"))));
    });
    secured.on("tlsClientError", () => undefined);
    await new Promise<void>((resolve) => secured.listen(0, "127.0.0.1", resolve));
    const listener = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => {
        const upstream = connect((secured.address() as AddressInfo).port, "127.0.0.1", () => {
          socket.pipe(upstream).pipe(socket);
          socket.write("S");
        });
        upstream.on("error", () => undefined);
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const pools = createPostgresPools({ privateNetworks: "allow", resolve: async () => ["127.0.0.1"] });
    try {
      const port = (listener.address() as AddressInfo).port;
      const outcome = (host: string, caCert?: string) =>
        pools
          .run(`${host}:${caCert}`, { host, port, database: "d", user: "u", password: "p", sslmode: "verify-full", caCert }, "SELECT 1")
          .result.then(() => null, (error: { kind: string }) => error.kind);
      expect(await outcome("db.example.com")).toBe("ssl");
      expect(await outcome("db.example.com", TEST_CA)).toBe("auth_failed");
      expect(await outcome("other.example.com", TEST_CA)).toBe("ssl");
    } finally {
      await pools.close();
      listener.close();
      secured.close();
    }
  });

  it("keep the saved CA certificate on an edit unless it is replaced or removed, and refuse one that can't be used", () => {
    const login = { host: "db.example.com", port: 5432, database: "d", user: "u", password: "p", sslmode: "verify-full" as const };
    const saved = { ...login, caCert: TEST_CA };
    const caCertOf = (body: Record<string, unknown>, stored?: typeof saved) => {
      const read = readConnection({ ...login, ...body }, stored);
      return read.ok ? (read.connection.caCert ?? null) : read.error;
    };
    expect(caCertOf({}, saved)).toBe(TEST_CA);
    expect(caCertOf({ url: "postgres://u:p@db.example.com/d" }, saved)).toBe(TEST_CA);
    expect(caCertOf({ caCert: "" }, saved)).toBeNull();
    expect(caCertOf({ caCert: `${TEST_KEY}\n${TEST_CERT}` }, saved)).toBe(TEST_CERT);
    expect(caCertOf({ caCert: TEST_KEY })).toContain("couldn't be read");
    expect(caCertOf({ caCert: TEST_CA.replace("MIIB", "AAAA") })).toContain("couldn't be read");
    expect(caCertOf({ caCert: `${TEST_CA}\n${TEST_CERT.slice(0, 300)}` })).toContain("couldn't be read");
    expect(caCertOf({ url: "postgres://u:p@db.example.com/d?sslmode=require", caCert: TEST_CA })).toContain("sslmode=verify-full");
    expect(caCertOf({ url: "postgres://u:p@db.example.com/d?sslmode=require" }, saved)).toContain("sslmode=verify-full");
    expect(caCertOf({ sslmode: "require" }, saved)).toBe(TEST_CA);
  });
});
