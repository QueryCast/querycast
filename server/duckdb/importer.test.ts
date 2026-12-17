/** Files an editor uploads: every format becomes a data snapshot, and a bad one says why without harming the server. */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { UploadLine } from "../../src/data/sourceProfile";
import { textTableToParquet } from "../../src/data/textParquet";
import { createEmptyReport } from "../../src/document/factory";
import { writeZip } from "../../src/persistence/zip";
import { silentLogger } from "../log";
import { ORIGIN, startTestServer, type TestServer } from "../test/harness";
import { createSnapshotEngine } from "./engine";
import { createImporter } from "./importer";
import { createTurns } from "./turns";

const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

const OWN_PAGE = { origin: ORIGIN, "x-requested-with": "QueryCast" };
const bytesOf = (text: string) => new TextEncoder().encode(text);

async function editor(settings: Record<string, unknown> = {}) {
  const server = await startTestServer({ settings });
  open.push(server);
  const created = await server.request("/api/reports", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(createEmptyReport("Sales")) });
  const { id } = (await created.json()) as { id: string };
  const send = (query: string, body: Uint8Array) =>
    server.request(`/api/reports/${id}/sources/ds/upload?${query}`, { method: "POST", headers: OWN_PAGE, body: body as BodyInit });
  return {
    server,
    send,
    async upload(query: string, body: Uint8Array): Promise<UploadLine> {
      const res = await send(query, body);
      const lines = (await res.text()).split("\n").filter(Boolean);
      return JSON.parse(lines.at(-1)!) as UploadLine;
    },
    async rows(): Promise<unknown[][]> {
      const res = await server.request(`/api/reports/${id}/sources/ds/fields`, { method: "POST", headers: OWN_PAGE, body: "{}" });
      const { fields } = (await res.json()) as { fields: unknown[] };
      const profile = await server.request(`/api/reports/${id}/sources/ds/profile`, { method: "POST", headers: OWN_PAGE, body: JSON.stringify({ fields }) });
      return ((await profile.json()) as { preview: { rows: unknown[][] } }).preview.rows;
    },
  };
}

const sheetXml = (rows: string) => `<worksheet><sheetData>${rows}</sheetData></worksheet>`;
const workbook = (sheets: Record<string, string>, sharedStrings?: { name: string; data: Uint8Array }) =>
  writeZip([
    { name: "xl/workbook.xml", data: bytesOf(`<workbook><sheets>${Object.keys(sheets).map((name, i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`) },
    { name: "xl/_rels/workbook.xml.rels", data: bytesOf(`<Relationships>${Object.keys(sheets).map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}${sharedStrings ? '<Relationship Id="rIdText" Type="sharedStrings" Target="sharedStrings.xml"/>' : ""}</Relationships>`) },
    ...(sharedStrings ? [sharedStrings] : []),
    ...Object.values(sheets).map((rows, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: bytesOf(sheetXml(rows)) })),
  ]);
const cells = (...values: string[]) => `<row>${values.map((v) => `<c t="str"><v>${v}</v></c>`).join("")}</row>`;

describe("uploading a file", () => {
  it.each([
    ["CSV", "name=a.csv", bytesOf("city,sales\nOslo,1\nRome,2\n")],
    ["TSV", "name=a.tsv", bytesOf("city\tsales\nOslo\t1\nRome\t2\n")],
    ["JSON", "name=a.json", bytesOf('[{"city":"Oslo","sales":1},{"city":"Rome","sales":2}]')],
    ["Parquet", "name=a.parquet", textTableToParquet({ columns: ["city", "sales"], rows: [["Oslo", "1"], ["Rome", "2"]] })],
    ["Excel", "name=a.xlsx&sheet=Second", workbook({ First: cells("no"), Second: cells("city", "sales") + cells("Oslo", "1") + cells("Rome", "2") })],
    ["a CSV under lines of notes", "name=a.csv", bytesOf("# Sales report\n# 2024, all shops\n\ncity,sales\nOslo,1\nRome,2\n")],
    ["a CSV compressed in parts", "name=a.csv&gzip=1", Buffer.concat([gzipSync("city,sales\nOs"), gzipSync("lo,1\nRome,2\n")])],
  ])("reads %s into typed rows charts can use", async (_, query, body) => {
    const { upload, rows } = await editor();
    const done = await upload(query, body);
    expect(done).toMatchObject({ done: true, columns: ["city", "sales"], snapshot: { rowCount: 2 }, fields: [{ type: "text" }, { type: "number" }] });
    expect(await rows()).toEqual([["Oslo", 1], ["Rome", 2]]);
  });

  it("pads short rows in a file that also has line breaks inside quotes", async () => {
    const { upload } = await editor();
    const lines = Array.from({ length: 2_000 }, (_, i) => (i % 7 ? `${i},"two\nlines",z` : `${i},short`));
    expect(await upload("name=a.csv", bytesOf(`a,b,c\n${lines.join("\n")}\n`))).toMatchObject({ done: true, snapshot: { rowCount: 2_000 } });
  });

  it("keeps a header that starts with # and values that do", async () => {
    const { upload } = await editor();
    expect(await upload("name=a.csv", bytesOf("#,tag\n1,#a\n2,#b\n"))).toMatchObject({ done: true, columns: ["#", "tag"], snapshot: { rowCount: 2 } });
    expect(await upload("name=a.csv", bytesOf("#tag\n#a\nb\n"))).toMatchObject({ done: true, columns: ["#tag"], snapshot: { rowCount: 2 } });
  });

  it("says why a file can't be read, without naming the server's files", async () => {
    const { upload } = await editor();
    const problem = async (query: string, body: Uint8Array) => {
      const line = await upload(query, body);
      return "error" in line ? line.error : line;
    };
    expect(await problem("name=a.csv", new Uint8Array(Buffer.from("a,b\ncaf\xe9,1\n", "latin1")))).toMatch(/not saved as UTF-8/);
    expect(await problem("name=a.xlsx", bytesOf("not a workbook"))).toMatch(/workbook|Excel/i);
    const farCell = '<row><c r="A1"><v>1</v></c></row><row><c r="ZZZZZZ2"><v>2</v></c></row>';
    expect(await problem("name=a.xlsx", workbook({ First: farCell }))).toMatch(/too large to read as Excel/);
    // A small file whose cells all show the same long text.
    const long = { name: "xl/sharedStrings.xml", data: bytesOf(`<sst><si><t>${"x".repeat(1_000_000)}</t></si></sst>`) };
    const repeated = `<row>${'<c t="s"><v>0</v></c>'.repeat(300)}</row>`;
    expect(await problem("name=a.xlsx", workbook({ First: repeated }, long))).toMatch(/too large to read as Excel/);
    for (const name of ["a.json", "a.parquet"]) {
      const said = await problem(`name=${name}`, bytesOf('{"a":'));
      expect(said).toMatch(/^This file could not be read: /);
      expect(said).not.toMatch(/\/uploads\//);
    }
  });

  it("refuses a file over the limit once unpacked, and one whose data is over it", async () => {
    const { send, upload } = await editor({ maxSnapshotMb: 0.01 });
    const bomb = await send("name=a.csv&gzip=1", gzipSync(Buffer.alloc(5_000_000, "a")));
    expect(bomb.status).toBe(413);
    const random = Array.from({ length: 1_500 }, () => crypto.randomUUID().slice(0, 20)).join("\n");
    expect(await upload("name=a.csv", bytesOf(`id\n${random}\n`))).toMatchObject({ error: expect.stringMatching(/data takes .* over the/) });
  });
});

it("reads one uploaded file's folder only, and leaves nothing behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "qc-import-"));
  const engine = createSnapshotEngine({ dir: join(dir, "cache"), memoryMb: 256, diskMb: 100, log: silentLogger });
  try {
    const importer = createImporter(engine);
    const signal = new AbortController().signal;
    const receive = (text: string) => importer.receive(new Blob([text]).stream(), { gzip: false, maxBytes: 1_000_000, owner: "ada", signal });
    const other = await receive("secret\n1\n");
    const mine = await receive("a\n1\n");
    await expect(engine.toParquet(mine.folder, `SELECT * FROM read_csv('${other.path}')`, join(mine.folder, "x.parquet"), 1_000_000)).rejects.toThrow(/Permission/);
    const one = await importer.convert(mine, { name: "a.csv", type: "" }, 1_000_000, () => undefined, signal);
    const again = await receive("a\n1\n");
    expect((await importer.convert(again, { name: "a.csv", type: "" }, 1_000_000, () => undefined, signal)).sha256).toBe(one.sha256);
    await Promise.all([other, mine, again].map((file) => file.release()));
    expect(await readdir(join(dir, "cache", "uploads"))).toEqual([]);

    // Someone who starts uploads and never finishes them leaves room for everyone else.
    const gone = new AbortController();
    const unfinished = () => new ReadableStream<Uint8Array>({ start: (stream) => stream.enqueue(new Uint8Array(900)) });
    const stuck = [1, 2, 3].map(() => importer.receive(unfinished(), { gzip: false, maxBytes: 1_000, owner: "eve", signal: gone.signal }).catch((error: unknown) => error));
    expect(await Promise.race(stuck)).toMatchObject({ status: 429 });
    const theirs = await importer.receive(new Blob(["a\n1\n"]).stream(), { gzip: false, maxBytes: 1_000, owner: "ada", signal });
    await theirs.release();
    gone.abort();
    await Promise.all(stuck);
  } finally {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("gives each person one job before anyone's next, whenever they joined, and carries on after one that fails", async () => {
  const turns = createTurns();
  const order: string[] = [];
  const held = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const started = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  const job = (owner: string, name: string) => {
    held.set(name, Promise.withResolvers());
    started.set(name, Promise.withResolvers());
    return turns.run(owner, async () => {
      order.push(name);
      started.get(name)!.resolve();
      await held.get(name)!.promise;
    });
  };
  const failed = job("ada", "ada 1").catch((error: unknown) => error);
  const rest = [job("ada", "ada 2"), job("bob", "bob 1")];
  held.get("ada 1")!.reject(new Error("unreadable"));
  expect(await failed).toMatchObject({ message: "unreadable" });
  await started.get("bob 1")!.promise;
  // Eve joins while Bob's job runs: Ada has waited longer.
  rest.push(job("eve", "eve 1"), job("bob", "bob 2"));
  for (const name of ["bob 1", "ada 2", "eve 1", "bob 2"]) held.get(name)!.resolve();
  await Promise.all(rest);
  expect(order).toEqual(["ada 1", "bob 1", "ada 2", "eve 1", "bob 2"]);
});
