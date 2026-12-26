/** The hand-written SQLite files, read back and edited by a real SQLite. */
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { beforeAll, describe, expect, it } from "vitest";
import { writeSqlite, type SqlValue } from "../src/persist/sqliteWriter";

let SQL: SqlJsStatic;
beforeAll(async () => { SQL = await initSqlJs(); });

const DOC = "CREATE TABLE document  (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)";
const ASSETS = "CREATE TABLE assets (id TEXT NOT NULL, level TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (id, level))";
const fill = (n: number, seed: number): Uint8Array<ArrayBuffer> => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 17 + (i >> 8)) & 255);
const hex = (n: number): string => (Math.imul(n + 1, 2654435761) >>> 0).toString(16).padStart(8, "0").repeat(8);
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && Buffer.compare(a, b) === 0;

async function open(rows: SqlValue[][], json = "{}"): Promise<InstanceType<SqlJsStatic["Database"]>> {
  const file = writeSqlite([{ name: "document", sql: DOC, rows: [[null, json]] }, { name: "assets", sql: ASSETS, rows, key: [0, 1] }]);
  const blob = await file.toBlob();
  expect(blob.size).toBe(file.size);
  const db = new SQL.Database(new Uint8Array(await blob.arrayBuffer()));
  const size = db.exec("PRAGMA page_size")[0].values[0][0] as number;
  expect(blob.size).toBe(size * (db.exec("PRAGMA page_count")[0].values[0][0] as number));
  expect(db.exec("PRAGMA integrity_check")[0].values).toEqual([["ok"]]);
  return db;
}

describe("SQLite writer", () => {
  it("keeps values of every size around the page boundaries, from blobs and bytes", async () => {
    // Local/overflow limits of 4096-byte pages, and one or several overflow pages.
    const sizes = [0, 1, 57, 58, 127, 488, 489, 490, 4000];
    for (let n = 3970; n < 4110; n += 3) sizes.push(n);
    for (const edge of [4092, 8184, 12276]) for (let d = -90; d <= 500; d += 59) sizes.push(edge + d);
    const data = sizes.map((n, i) => fill(n, i));
    const db = await open(data.map((d, i) => [hex(i), "original", i % 2 ? d : new Blob([d])]));
    data.forEach((d, i) => {
      const got = db.exec("SELECT bytes FROM assets WHERE id = ? AND level = 'original'", [hex(i)])[0].values[0][0] as Uint8Array;
      expect(same(got, d)).toBe(true);
    });
    db.close();
  });

  it("builds trees of every shape: no rows, a few, and several levels", async () => {
    for (const n of [0, 1, 2, 3, ...Array.from({ length: 90 }, (_, i) => 30 + i), 1500, 9000]) {
      const db = await open(Array.from({ length: n }, (_, i) => [hex(i), ["original", "large", "small", "meta"][i % 4], fill(i % 40, i)]));
      expect(db.exec("SELECT count(*) FROM assets")[0].values[0][0]).toBe(n);
      if (n) expect(db.exec("SELECT level FROM assets WHERE id = ?", [hex(n - 1)])[0].values).toHaveLength(1);
      db.close();
    }
  }, 30_000);

  it("holds a long document with any characters", async () => {
    const json = JSON.stringify({ t: "è 漢字 😀 'quote' \"\n".repeat(20_000) });
    const db = await open([], json);
    expect(db.exec("SELECT json FROM document WHERE id = 1")[0].values[0][0]).toBe(json);
    db.close();
  });

  it("can be edited afterwards, as the desktop app does", async () => {
    const db = await open(Array.from({ length: 400 }, (_, i) => [hex(i), "original", fill(i * 40, i)]));
    db.run("INSERT INTO document (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json", ["x".repeat(50_000)]);
    for (let i = 0; i < 400; i += 3) db.run("DELETE FROM assets WHERE id = ?", [hex(i)]);
    for (let i = 1000; i < 1200; i++) db.run("INSERT OR IGNORE INTO assets VALUES (?, 'large', ?)", [hex(i), fill(5000, i)]);
    db.run("INSERT OR IGNORE INTO assets VALUES (?, 'original', ?)", [hex(1), fill(3, 3)]);
    expect(db.exec("PRAGMA integrity_check")[0].values).toEqual([["ok"]]);
    expect(same(db.exec("SELECT bytes FROM assets WHERE id = ?", [hex(1)])[0].values[0][0] as Uint8Array, fill(40, 1))).toBe(true);
    db.exec("VACUUM");
    expect(db.exec("PRAGMA integrity_check")[0].values).toEqual([["ok"]]);
    db.close();
  });

  it("uses larger pages for a heavy file", async () => {
    const big = new Blob([fill(1 << 20, 1)]);
    const db = await open(Array.from({ length: 130 }, (_, i) => [hex(i), "original", new Blob([big, `${i}`])]));
    expect(db.exec("PRAGMA page_size")[0].values[0][0]).toBe(16384);
    expect(db.exec("SELECT count(*) FROM assets WHERE length(bytes) > 1048576")[0].values[0][0]).toBe(130);
    db.close();
  }, 30_000);

  it("gives the same bytes whatever the chunk size, and again a second time", async () => {
    const file = writeSqlite([{ name: "assets", sql: ASSETS, key: [0, 1], rows: Array.from({ length: 9 }, (_, i) => [hex(i), "original", new Blob([fill(i * 7001, i)])]) }]);
    const read = async (n?: number): Promise<Uint8Array> => {
      const got: Uint8Array[] = [];
      for await (const c of file.chunks(n)) got.push(c);
      expect(new Set(got.map((c) => c.buffer)).size).toBe(got.length);
      return Buffer.concat(got);
    };
    const whole = await read();
    expect(whole.length).toBe(file.size);
    for (const n of [undefined, 1000, 4096, 5003, 65536]) expect(same(await read(n), whole)).toBe(true);
  });

  it("refuses what it cannot write correctly", () => {
    const rows: SqlValue[][] = [["a", "b", null], ["a", "b", null]];
    expect(() => writeSqlite([{ name: "assets", sql: ASSETS, rows, key: [0, 1] }])).toThrow(/duplicate/);
    expect(() => writeSqlite([{ name: "assets", sql: ASSETS, rows: [["a".repeat(2000), "b", null]], key: [0, 1] }])).toThrow(/too long/);
    expect(() => writeSqlite([{ name: "t", sql: "CREATE TABLE t (a)", rows: [[1.5]] }])).toThrow(/number/);
  });

  it("matches the schema rows SQLite itself writes", async () => {
    const ref = new SQL.Database();
    ref.exec(`${DOC}; ${ASSETS};`);
    const db = await open([]);
    const q = "SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name";
    expect(db.exec(q)[0].values).toEqual(ref.exec(q)[0].values);
    db.close(); ref.close();
  });
});
