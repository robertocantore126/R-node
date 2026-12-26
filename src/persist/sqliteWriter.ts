/**
 * Writes a complete SQLite database as a stream, without an SQLite engine.
 *
 * Why: the web save used to copy every picture into an in-memory database and
 * export it — the whole file in memory twice, on every Ctrl+S, with a ceiling
 * at what WebAssembly can address. Here the layout is worked out from the SIZES
 * of the pictures alone; their bytes are read a few megabytes at a time while
 * the file is being written, and never held together.
 *
 * (Two other ways were measured and are slower: one Blob made of slices of the
 * pictures' blobs — a slice costs 0.1 ms and there is one per page — and
 * patching the changed pages of the existing file, which the browser starts by
 * copying the whole file.)
 *
 * It produces the plain file format (https://www.sqlite.org/fileformat2.html):
 * rowid tables, the automatic index of a PRIMARY KEY, overflow pages. Nothing
 * else is supported, and what is not supported throws. The files are checked
 * against real SQLite engines in tests/sqliteWriter.test.ts.
 */

export type SqlValue = number | string | Uint8Array | Blob | null;

export interface SqliteTable {
  name: string;
  /** The CREATE statement as SQLite stores it ("CREATE TABLE name (…"). */
  sql: string;
  /** In rowid order (1, 2, 3…). An INTEGER PRIMARY KEY column is given as null. */
  rows: SqlValue[][];
  /** Columns of a PRIMARY KEY that needs an index, or none. */
  key?: number[];
}

/** A piece of a blob, not read yet. */
interface Piece { blob: Blob; from: number; size: number }
type Part = Uint8Array | Piece;
interface Cell { parts: Part[]; size: number }

const enc = new TextEncoder();
const PENDING_BYTE = 0x40000000;
const MAX_VALUE = 1_000_000_000; // SQLITE_MAX_LENGTH: no engine reads a longer one

const sizeOf = (p: Part): number => (p instanceof Uint8Array ? p.byteLength : p.size);
const cut = (p: Part, from: number, to: number): Part =>
  p instanceof Uint8Array ? p.subarray(from, to) : { blob: p.blob, from: p.from + from, size: to - from };

function varint(n: number): number[] {
  const out = [n % 128];
  for (n = Math.floor(n / 128); n > 0; n = Math.floor(n / 128)) out.unshift((n % 128) + 128);
  if (out.length > 8) throw new Error("sqlite: number too large");
  return out;
}

function u32(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}

/** One row (or index key) in SQLite's record format. */
function record(values: SqlValue[]): Cell {
  const types: number[] = [];
  const body: Part[] = [];
  for (const v of values) {
    if (v === null) types.push(...varint(0));
    else if (typeof v === "number") {
      if (!Number.isInteger(v) || v < 0 || v > 0x7fffffff) throw new Error("sqlite: unsupported number");
      if (v < 2) types.push(8 + v);
      else {
        const bytes = v <= 0x7f ? 1 : v <= 0x7fff ? 2 : v <= 0x7fffff ? 3 : 4;
        types.push(bytes);
        body.push(u32(v).subarray(4 - bytes));
      }
    } else {
      const text = typeof v === "string";
      const data: Part = text ? enc.encode(v) : v instanceof Uint8Array ? v : { blob: v, from: 0, size: v.size };
      const n = sizeOf(data);
      if (n > MAX_VALUE) throw new Error("sqlite: a value is larger than 1 GB");
      types.push(...varint(n * 2 + (text ? 13 : 12)));
      if (n > 0) body.push(data);
    }
  }
  // The header counts its own length.
  let head = types.length + 1;
  if (varint(head).length > 1) head = types.length + varint(types.length + 2).length;
  return { parts: [new Uint8Array([...varint(head), ...types]), ...body], size: head + body.reduce((s, p) => s + sizeOf(p), 0) };
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

class Pager {
  /** Page n is pages[n - 1]; its parts add up to exactly one page. */
  readonly pages: Part[][] = [[]]; // page 1 is written last

  constructor(readonly size: number) {}

  /** The next page number. The page over byte 2^30 is SQLite's lock page and
   *  must stay unused. */
  next(): number {
    if (this.pages.length * this.size === PENDING_BYTE) this.pages.push([new Uint8Array(this.size)]);
    return this.pages.length + 1;
  }

  add(parts: Part[]): number {
    const n = this.next();
    this.pages.push(parts);
    return n;
  }

  /** What of a payload stays in its cell; the rest goes to a chain of overflow pages. */
  spill(payload: Cell, maxLocal: number): Cell {
    if (payload.size <= maxLocal) return payload;
    const min = Math.floor(((this.size - 12) * 32) / 255) - 23;
    const room = this.size - 4;
    const k = min + ((payload.size - min) % room);
    const local = k <= maxLocal ? k : min;
    const take = reader(payload.parts);
    const parts = take(local);
    const first = this.next();
    for (let left = payload.size - local; left > 0; left -= room) {
      const n = Math.min(left, room);
      // The page after this one is known only once this one is in place.
      const page: Part[] = [];
      this.add(page);
      const following = left > room ? this.next() : 0;
      page.push(u32(following), ...take(n));
      if (n < room) page.push(new Uint8Array(room - n));
    }
    return { parts: [...parts, u32(first)], size: local + 4 };
  }

  /** A b-tree page. `offset`: the 100-byte file header in front, on page 1. */
  btree(type: number, cells: Cell[], right: number | null, offset = 0): Part[] {
    const head = offset + (right === null ? 8 : 12);
    let at = this.size - cells.reduce((s, c) => s + c.size, 0);
    const start = head + cells.length * 2;
    if (at < start) throw new Error("sqlite: page overflow");
    const top = new Uint8Array(at);
    const v = new DataView(top.buffer);
    v.setUint8(offset, type);
    v.setUint16(offset + 3, cells.length);
    v.setUint16(offset + 5, at % 65536); // 65536 is written as 0
    if (right !== null) v.setUint32(offset + 8, right);
    const parts: Part[] = [top];
    cells.forEach((c, i) => {
      v.setUint16(head + i * 2, at);
      at += c.size;
      parts.push(...c.parts);
    });
    return parts;
  }

  /** How many cells from `from` fit on one page. */
  fit(cells: Cell[], from: number, head: number): number {
    let room = this.size - head, n = 0;
    while (from + n < cells.length && cells[from + n].size + 2 <= room) room -= cells[from + n++].size + 2;
    if (n === 0 && from < cells.length) throw new Error("sqlite: cell too large");
    return n;
  }
}

/** Reads through a list of parts, in order, without joining them. */
function reader(parts: Part[]): (n: number) => Part[] {
  let i = 0, at = 0;
  return (n) => {
    const out: Part[] = [];
    while (n > 0) {
      const size = sizeOf(parts[i]) - at;
      const some = Math.min(size, n);
      out.push(cut(parts[i], at, at + some));
      n -= some;
      if (some === size) { i++; at = 0; } else at += some;
    }
    return out;
  };
}

const withChild = (child: number, rest: Part[], size: number): Cell => ({ parts: [u32(child), ...rest], size: size + 4 });

/** The b-tree of a table. Returns its root page. */
function writeTable(pager: Pager, rows: SqlValue[][]): number {
  const leaves = rows.map((values, i) => {
    const payload = record(values);
    const head = new Uint8Array([...varint(payload.size), ...varint(i + 1)]);
    const cell = pager.spill(payload, pager.size - 35);
    return { parts: [head, ...cell.parts], size: head.length + cell.size };
  });
  let level: { page: number; last: number }[] = [];
  for (let i = 0; i < leaves.length || level.length === 0; ) {
    const n = leaves.length ? pager.fit(leaves, i, 8) : 0;
    i += n;
    level.push({ page: pager.add(pager.btree(0x0d, leaves.slice(i - n, i), null)), last: i });
    if (n === 0) break;
  }
  while (level.length > 1) {
    const cells = level.map(({ page, last }) => { const key = varint(last); return withChild(page, [new Uint8Array(key)], key.length); });
    const up: typeof level = [];
    for (let i = 0; i < level.length; ) {
      // The last child of a page has no cell: it is the right-most pointer.
      let n = Math.min(pager.fit(cells, i, 12), level.length - i - 1);
      if (level.length - i - n - 1 === 1) n--; // never leave one child alone on the next page
      const right = level[i + n];
      up.push({ page: pager.add(pager.btree(0x05, cells.slice(i, i + n), right.page)), last: right.last });
      i += n + 1;
    }
    level = up;
  }
  return level[0].page;
}

/** The b-tree of an index over sorted keys. Returns its root page. */
function writeIndex(pager: Pager, keys: Cell[]): number {
  const maxLocal = Math.floor(((pager.size - 12) * 64) / 255) - 23;
  let separators = keys.map((k) => {
    if (k.size > maxLocal) throw new Error("sqlite: index key too long");
    const head = new Uint8Array(varint(k.size));
    return { parts: [head, ...k.parts], size: head.length + k.size };
  });
  let children: number[] | null = null; // none below the leaves
  for (;;) {
    const cells: Cell[] = children ? separators.map((c, i) => withChild(children![i], c.parts, c.size)) : separators;
    const pages: number[] = [];
    const up: Cell[] = [];
    for (let i = 0; ; ) {
      let n = cells.length ? pager.fit(cells, i, children ? 12 : 8) : 0;
      // The key after a full page moves up between it and the next one, which
      // must still be left with a key of its own.
      if (cells.length - i - n === 1) n--;
      pages.push(pager.add(pager.btree(children ? 0x02 : 0x0a, cells.slice(i, i + n), children ? children[i + n] : null)));
      i += n;
      if (i >= cells.length) break;
      up.push(separators[i++]);
    }
    if (pages.length === 1) return pages[0];
    separators = up;
    children = pages;
  }
}

/** A file laid out but not produced yet. Its content can be read more than once. */
export class SqliteFile {
  constructor(readonly size: number, private readonly parts: Part[]) {}

  /** The bytes in order, in chunks of up to `chunkSize`. Each chunk is a new buffer. */
  async *chunks(chunkSize = 8 * 1024 * 1024): AsyncGenerator<Uint8Array<ArrayBuffer>> {
    let out = new Uint8Array(Math.min(chunkSize, this.size));
    let at = 0, done = 0;
    // The stretch of a blob read last: consecutive pages take their turn from it.
    let blob: Blob | null = null, bytes = new Uint8Array(0), start = 0;
    for (const part of this.parts) {
      for (let used = 0, size = sizeOf(part); used < size; ) {
        const n = Math.min(size - used, out.length - at);
        if (part instanceof Uint8Array) out.set(part.subarray(used, used + n), at);
        else {
          for (let got = 0; got < n; ) {
            const from = part.from + used + got;
            if (blob !== part.blob || from < start || from >= start + bytes.length) {
              blob = part.blob;
              start = from;
              const piece = from === 0 && blob.size <= chunkSize ? blob : blob.slice(from, from + chunkSize);
              bytes = new Uint8Array(await piece.arrayBuffer());
              if (bytes.length === 0) throw new Error("a stored picture is shorter than expected");
            }
            const some = bytes.subarray(from - start, from - start + n - got);
            out.set(some, at + got);
            got += some.length;
          }
        }
        at += n;
        used += n;
        if (at === out.length) {
          done += at;
          yield out;
          out = new Uint8Array(Math.min(chunkSize, this.size - done));
          at = 0;
        }
      }
    }
  }

  /** The whole file as one Blob, for a download: the browser keeps it, on disk when it is large. */
  async toBlob(): Promise<Blob> {
    const parts: Blob[] = [];
    for await (const chunk of this.chunks()) parts.push(new Blob([chunk]));
    return new Blob(parts, { type: "application/vnd.sqlite3" });
  }
}

export function writeSqlite(tables: SqliteTable[]): SqliteFile {
  // SQLite's own page size (4096) until it would make too many pages: a
  // gigabyte would be 250,000 of them.
  const total = tables.reduce((s, t) => s + t.rows.reduce((r, row) => r + row.reduce<number>((c, v) => c + (v instanceof Blob ? v.size : 0), 0), 0), 0);
  let size = 4096;
  while (size < 65536 && total / size > 16384) size *= 2;

  const pager = new Pager(size);
  const schema: SqlValue[][] = [];
  for (const t of tables) {
    schema.push(["table", t.name, t.name, writeTable(pager, t.rows), t.sql]);
    if (!t.key) continue;
    const keys = t.rows.map((row, i) => {
      const cols = t.key!.map((c) => {
        const v = row[c];
        if (typeof v !== "string") throw new Error("sqlite: only text keys are supported");
        return { text: v, bytes: enc.encode(v) };
      });
      return { cols, rowid: i + 1 };
    });
    const compare = (a: (typeof keys)[number], b: (typeof keys)[number]): number => {
      for (let c = 0; c < a.cols.length; c++) {
        const d = compareBytes(a.cols[c].bytes, b.cols[c].bytes);
        if (d) return d;
      }
      return 0;
    };
    keys.sort(compare);
    for (let i = 1; i < keys.length; i++) if (compare(keys[i - 1], keys[i]) === 0) throw new Error(`sqlite: duplicate key in ${t.name}`);
    const root = writeIndex(pager, keys.map((k) => record([...k.cols.map((c) => c.text), k.rowid])));
    schema.push(["index", `sqlite_autoindex_${t.name}_1`, t.name, root, null]);
  }

  const cells = schema.map((values, i) => {
    const payload = record(values);
    const head = new Uint8Array([...varint(payload.size), ...varint(i + 1)]);
    return { parts: [head, ...payload.parts], size: head.length + payload.size };
  });
  const first = pager.btree(0x0d, cells, null, 100);
  const header = first[0] as Uint8Array;
  header.set(enc.encode("SQLite format 3\0"));
  const v = new DataView(header.buffer);
  v.setUint16(16, size === 65536 ? 1 : size);
  header.set([1, 1, 0, 64, 32, 32], 18); // rollback journal, no reserved bytes, fixed fractions
  v.setUint32(24, 1); // change counter
  v.setUint32(28, pager.pages.length);
  v.setUint32(40, 1); // schema cookie
  v.setUint32(44, 4); // schema format
  v.setUint32(56, 1); // UTF-8
  v.setUint32(92, 1); // the change counter the page count is valid for
  v.setUint32(96, 3045000); // written as SQLite 3.45 would
  pager.pages[0] = first;

  return new SqliteFile(pager.pages.length * size, pager.pages.flat());
}
