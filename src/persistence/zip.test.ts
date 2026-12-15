import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { crc32, readZip, writeZip } from "./zip";

const text = (s: string) => new TextEncoder().encode(s);

describe("zip", () => {
  it("crc32 matches the standard check value", () => {
    expect(crc32(text("123456789"))).toBe(0xcbf43926);
  });

  it("round-trips entries byte for byte, in order, including empty and binary ones", async () => {
    const binary = new Uint8Array(70_000).map((_, i) => (i * 31) & 0xff);
    const bytes = writeZip([
      { name: "report.json", data: text('{"a":1}') },
      { name: "data/empty.bin", data: new Uint8Array(0) },
      { name: "data/ünï.parquet", data: binary },
    ]);
    expect(Array.from(bytes.subarray(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const entries = await readZip(bytes);
    expect(entries.map((e) => e.name)).toEqual(["report.json", "data/empty.bin", "data/ünï.parquet"]);
    expect(entries[2]!.data).toEqual(binary);
    expect(entries[1]!.data.byteLength).toBe(0);
  });

  it("reads deflate-compressed entries written by other tools", async () => {
    const payload = text("hello hello hello hello hello");
    const stored = writeZip([{ name: "a.txt", data: payload }]);
    const compressed = new Uint8Array(deflateRawSync(payload));
    const nameLen = 5;
    const localSize = 30 + nameLen + payload.length;
    const rebuilt = new Uint8Array(stored.length - payload.length + compressed.length);
    rebuilt.set(stored.subarray(0, 30 + nameLen));
    rebuilt.set(compressed, 30 + nameLen);
    rebuilt.set(stored.subarray(localSize), 30 + nameLen + compressed.length);
    const rv = new DataView(rebuilt.buffer);
    rv.setUint16(8, 8, true); // local: method
    rv.setUint32(18, compressed.length, true); // local: compressed size
    const cd = 30 + nameLen + compressed.length;
    rv.setUint16(cd + 10, 8, true); // central: method
    rv.setUint32(cd + 20, compressed.length, true); // central: compressed size
    rv.setUint32(rebuilt.length - 22 + 16, cd, true); // end record: central directory offset
    await expect(readZip(rebuilt, () => true, 10)).rejects.toThrow(/unpacks/);
    await expect(readZip(stored, () => true, 10)).rejects.toThrow(/unpacks/);
    const entries = await readZip(rebuilt);
    expect(new TextDecoder().decode(entries[0]!.data)).toBe("hello hello hello hello hello");
  });

  it("rejects bytes that are not a zip, and entries whose checksum is wrong", async () => {
    await expect(readZip(text("{ not a zip"))).rejects.toThrow(/zip/i);
    const bytes = writeZip([{ name: "a.txt", data: text("abcdef") }]);
    bytes[30 + 5]! ^= 0xff;
    await expect(readZip(bytes)).rejects.toThrow(/checksum|corrupt/i);
  });
});
