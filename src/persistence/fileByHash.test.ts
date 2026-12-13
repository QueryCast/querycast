import { describe, expect, it, vi } from "vitest";
import { readFileByHash } from "./fileByHash";
import { sha256Hex } from "./sha256";

const file = (text: string) => new File([text], "ds_1.parquet", { type: "application/vnd.apache.parquet" });
const hashOf = async (f: File) => sha256Hex(new Uint8Array(await f.arrayBuffer()));
const expected = async (f: File) => ({ sha256: await hashOf(f), name: "ds_1.parquet", type: "application/vnd.apache.parquet" });

describe("readFileByHash", () => {
  it("reads by hash when the store can, without reading by id", async () => {
    const older = file("older");
    const getByHash = vi.fn(async () => older);
    const getById = vi.fn(async () => file("newer"));
    expect(await readFileByHash({ getByHash, getById }, await expected(older))).toBe(older);
    expect(getByHash).toHaveBeenCalledWith(await hashOf(older), "ds_1.parquet", "application/vnd.apache.parquet");
    expect(getById).not.toHaveBeenCalled();
  });

  it("falls back to the file under its id only when its bytes are the ones expected", async () => {
    const older = file("older");
    expect(await readFileByHash({ getById: async () => older }, await expected(older))).toBe(older);
    expect(await readFileByHash({ getById: async () => file("newer") }, await expected(older))).toBeNull();
  });

  it("takes a store's 'not stored' as final: the file under the id is other bytes, so it is not downloaded", async () => {
    const older = file("older");
    const getById = vi.fn(async () => file("newer"));
    expect(await readFileByHash({ getByHash: async () => null, getById }, await expected(older))).toBeNull();
    expect(getById).not.toHaveBeenCalled();
  });

  it("falls back to the id, checked, when reading by hash fails (offline)", async () => {
    const older = file("older");
    const failing = async () => Promise.reject(new Error("offline"));
    expect(await readFileByHash({ getByHash: failing, getById: async () => older }, await expected(older))).toBe(older);
    expect(await readFileByHash({ getByHash: failing, getById: async () => file("newer") }, await expected(older))).toBeNull();
  });

  it("is null when nothing is stored", async () => {
    expect(await readFileByHash({ getById: async () => null }, await expected(file("x")))).toBeNull();
  });
});
