import { describe, expect, it } from "vitest";
import { createHttpFileRepository, SNAPSHOT_TYPE, type FetchLike } from "./httpRepositories";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function repository(storage: Response) {
  const fetch: FetchLike = async (url) => {
    if (url.endsWith("/api/blobs/uploads")) return json({ exists: false, url: "/blobs/ws/x?sig=1", method: "PUT", headers: {}, expiresAt: "2030-01-01T00:00:00Z" });
    if (url.includes("/blobs/ws/")) return storage;
    return json({}, 204);
  };
  return createHttpFileRepository({ fetch });
}

describe("file errors say what was being saved or opened", () => {
  it("names a data snapshot when its bytes could not be stored", async () => {
    const files = repository(json({ error: "disk full" }, 500));
    const failure = files.put("r", "ds_1", new File(["PAR1"], "ds_1.parquet", { type: SNAPSHOT_TYPE }));
    await expect(failure).rejects.toThrow("Saving the data snapshot failed (500): disk full");
  });

  it("calls any other file a file, and never an upload", async () => {
    const files = repository(json({ error: "nope" }, 500));
    const failure = files.put("r", "img_1", new File(["x"], "logo.png", { type: "image/png" }));
    await expect(failure).rejects.toThrow("Saving the file failed (500): nope");
    await expect(failure).rejects.not.toThrow(/upload/i);
  });
});
