/**
 * The server writes bound sheets' data snapshots with this, since it never runs DuckDB: no DOM, no DuckDB imports.
 * Deliberately minimal (one row group, one PLAIN page per column). Deterministic: the same table always gives the same
 * bytes, so an unchanged sheet hashes the same and the refresh skips the swap.
 */
import type { TextTable } from "./sheetValues";

export type TextParquetOptions = {
  compress?: (bytes: Uint8Array) => Uint8Array;
};

const MAGIC = new TextEncoder().encode("PAR1");
const utf8 = new TextEncoder();

// Thrift compact protocol type ids.
const T_I32 = 5;
const T_I64 = 6;
const T_BINARY = 8;
const T_LIST = 9;
const T_STRUCT = 12;

class Bytes {
  private buf = new Uint8Array(1024);
  length = 0;

  private reserve(n: number): void {
    if (this.length + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }

  byte(value: number): void {
    this.reserve(1);
    this.buf[this.length++] = value & 0xff;
  }

  bytes(value: Uint8Array): void {
    this.reserve(value.length);
    this.buf.set(value, this.length);
    this.length += value.length;
  }

  u32le(value: number): void {
    this.reserve(4);
    this.buf[this.length++] = value & 0xff;
    this.buf[this.length++] = (value >>> 8) & 0xff;
    this.buf[this.length++] = (value >>> 16) & 0xff;
    this.buf[this.length++] = (value >>> 24) & 0xff;
  }

  /** Unsigned LEB128, for values up to 2^53. */
  varint(value: number): void {
    let v = value;
    while (v >= 0x80) {
      this.byte((v % 0x80) | 0x80);
      v = Math.floor(v / 0x80);
    }
    this.byte(v);
  }

  done(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

/** Thrift compact protocol: just the parts Parquet's metadata uses. */
class Compact {
  readonly out = new Bytes();
  private lastField: number[] = [0];

  private fieldHeader(id: number, type: number): void {
    const last = this.lastField[this.lastField.length - 1]!;
    const delta = id - last;
    if (delta > 0 && delta <= 15) this.out.byte((delta << 4) | type);
    else {
      this.out.byte(type);
      this.zigzag(id);
    }
    this.lastField[this.lastField.length - 1] = id;
  }

  private zigzag(value: number): void {
    this.out.varint(value >= 0 ? value * 2 : -value * 2 - 1);
  }

  i32(id: number, value: number): this {
    this.fieldHeader(id, T_I32);
    this.zigzag(value);
    return this;
  }

  i64(id: number, value: number): this {
    this.fieldHeader(id, T_I64);
    this.zigzag(value);
    return this;
  }

  string(id: number, value: string): this {
    this.fieldHeader(id, T_BINARY);
    const bytes = utf8.encode(value);
    this.out.varint(bytes.length);
    this.out.bytes(bytes);
    return this;
  }

  private listHeader(size: number, elementType: number): void {
    if (size < 15) this.out.byte((size << 4) | elementType);
    else {
      this.out.byte(0xf0 | elementType);
      this.out.varint(size);
    }
  }

  i32List(id: number, values: number[]): this {
    this.fieldHeader(id, T_LIST);
    this.listHeader(values.length, T_I32);
    for (const value of values) this.zigzag(value);
    return this;
  }

  stringList(id: number, values: string[]): this {
    this.fieldHeader(id, T_LIST);
    this.listHeader(values.length, T_BINARY);
    for (const value of values) {
      const bytes = utf8.encode(value);
      this.out.varint(bytes.length);
      this.out.bytes(bytes);
    }
    return this;
  }

  struct(id: number, body: (w: this) => void): this {
    this.fieldHeader(id, T_STRUCT);
    this.lastField.push(0);
    body(this);
    this.out.byte(0);
    this.lastField.pop();
    return this;
  }

  structList<T>(id: number, items: readonly T[], body: (w: this, item: T) => void): this {
    this.fieldHeader(id, T_LIST);
    this.listHeader(items.length, T_STRUCT);
    for (const item of items) {
      this.lastField.push(0);
      body(this, item);
      this.out.byte(0);
      this.lastField.pop();
    }
    return this;
  }

  end(): Uint8Array {
    this.out.byte(0);
    return this.out.done();
  }
}

// Parquet enum values.
const BYTE_ARRAY = 6;
const OPTIONAL = 1;
const UTF8 = 0;
const DATA_PAGE = 0;
const PLAIN = 0;
const RLE = 3;
const UNCOMPRESSED = 0;
const GZIP = 2;

/** One column's page body: definition levels (bit-packed, length-prefixed), then the non-null values PLAIN-encoded. */
function pageBody(rows: readonly (readonly (string | null)[])[], column: number): Uint8Array {
  const levels = new Bytes();
  const groups = Math.ceil(rows.length / 8);
  if (groups > 0) {
    levels.varint(groups * 2 + 1); // bit-packed run of `groups` groups of 8 values, bit width 1
    for (let g = 0; g < groups; g++) {
      let byte = 0;
      for (let i = 0; i < 8; i++) {
        const row = rows[g * 8 + i];
        if (row && row[column] != null) byte |= 1 << i;
      }
      levels.byte(byte);
    }
  }
  const body = new Bytes();
  body.u32le(levels.length);
  body.bytes(levels.done());
  for (const row of rows) {
    const cell = row[column];
    if (cell == null) continue;
    const bytes = utf8.encode(cell);
    body.u32le(bytes.length);
    body.bytes(bytes);
  }
  return body.done();
}

/** Needs at least one column. */
export function textTableToParquet(table: TextTable, options: TextParquetOptions = {}): Uint8Array {
  if (table.columns.length === 0) throw new Error("A Parquet file needs at least one column.");
  const numRows = table.rows.length;
  const codec = options.compress ? GZIP : UNCOMPRESSED;
  const file = new Bytes();
  file.bytes(MAGIC);
  const chunks: { offset: number; uncompressed: number; compressed: number }[] = [];
  for (let c = 0; c < table.columns.length; c++) {
    const raw = pageBody(table.rows, c);
    const stored = options.compress ? options.compress(raw) : raw;
    const header = new Compact()
      .i32(1, DATA_PAGE)
      .i32(2, raw.length)
      .i32(3, stored.length)
      .struct(5, (w) => w.i32(1, numRows).i32(2, PLAIN).i32(3, RLE).i32(4, RLE))
      .end();
    const offset = file.length;
    file.bytes(header);
    file.bytes(stored);
    chunks.push({ offset, uncompressed: header.length + raw.length, compressed: header.length + stored.length });
  }
  const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.uncompressed, 0);
  const meta = new Compact()
    .i32(1, 1)
    .structList(2, [{ root: true, name: "schema" }, ...table.columns.map((name) => ({ root: false, name }))], (w, element) => {
      if (element.root) {
        w.string(4, element.name).i32(5, table.columns.length);
        return;
      }
      w.i32(1, BYTE_ARRAY)
        .i32(3, OPTIONAL)
        .string(4, element.name)
        .i32(6, UTF8)
        .struct(10, (logical) => logical.struct(1, () => {})); // LogicalType STRING
    })
    .i64(3, numRows)
    .structList(4, [0], (w) => {
      w.structList(1, chunks, (cw, chunk) => {
        const c = chunks.indexOf(chunk);
        cw.i64(2, chunk.offset).struct(3, (m) =>
          m
            .i32(1, BYTE_ARRAY)
            .i32List(2, [PLAIN, RLE])
            .stringList(3, [table.columns[c]!])
            .i32(4, codec)
            .i64(5, numRows)
            .i64(6, chunk.uncompressed)
            .i64(7, chunk.compressed)
            .i64(9, chunk.offset),
        );
      })
        .i64(2, totalBytes)
        .i64(3, numRows);
    })
    .string(6, "querycast")
    .end();
  file.bytes(meta);
  file.u32le(meta.length);
  file.bytes(MAGIC);
  return file.done();
}
