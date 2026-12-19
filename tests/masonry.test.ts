/**
 * The seamless gallery: four equal columns, no space between the pictures,
 * whatever is moved or resized.
 */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import type { GalleryItem } from "../src/core/types";
import { EditorStore } from "../src/editor/store";
import { galleryExtent, measureTopic, positionedImageSlots } from "../src/layout/measure";
import {
  insertTiles, MASONRY_COL_W, MASONRY_COLS, masonryDropAt, masonryLayout, MASONRY_MIN_H, moveTile, neighborTile, removeTile, resetTile, resizeTile, tileEdgesAt,
} from "../src/layout/masonry";
import type { StorageAdapter } from "../src/persist/storage";

const memory: StorageAdapter = { label: "test", async load() { return []; }, async save() { /* no-op */ } };
const pics = (...ratios: number[]): GalleryItem[] => ratios.map((ratio, i) => ({ id: `p${i}`, ratio }));
const ids = (items: GalleryItem[]): string[] => items.map((i) => i.id);

/** Every column is covered from the top to its last picture, once. */
function expectSeamless(items: GalleryItem[], note = ""): void {
  const { tiles, h } = masonryLayout(items);
  expect(tiles.length).toBe(items.length);
  for (const t of tiles) {
    expect(Number.isInteger(t.x) && Number.isInteger(t.w) && t.x >= 0 && t.w >= 1 && t.x + t.w <= MASONRY_COLS, `${note} columns ${JSON.stringify(t)}`).toBe(true);
    expect(t.h, note).toBeGreaterThan(0);
  }
  let longest = 0;
  for (let c = 0; c < MASONRY_COLS; c++) {
    let y = 0;
    for (const t of tiles.filter((u) => u.x <= c && u.x + u.w > c).sort((a, b) => a.y - b.y)) {
      expect(Math.abs(t.y - y), `${note} column ${c} at ${y}: ${JSON.stringify(tiles)}`).toBeLessThan(1e-6);
      y = t.y + t.h;
    }
    longest = Math.max(longest, y);
  }
  expect(h).toBeCloseTo(longest, 6);
}

describe("layout", () => {
  it("fills the shortest column, each picture in its own proportions", () => {
    const { tiles } = masonryLayout(pics(1, 0.5, 1, 2, 1));
    expect(tiles.map((t) => [t.x, t.y, t.w, t.h])).toEqual([[0, 0, 1, 1], [1, 0, 1, 2], [2, 0, 1, 1], [3, 0, 1, 0.5], [3, 0.5, 1, 1]]);
  });

  it("levels the pictures above a wide one instead of leaving a hole", () => {
    const items = [...pics(1, 0.8, 1, 1), { id: "wide", ratio: 2, span: 2, col: 0 }];
    expectSeamless(items);
    const { tiles } = masonryLayout(items);
    expect(tiles[0].h).toBeCloseTo(1.125);
    expect(tiles[1].h).toBeCloseTo(1.125);
  });

  it("keeps the height the user gave, and crops the other picture to meet it", () => {
    const items: GalleryItem[] = [{ id: "a", ratio: 1, tall: 0.9 }, { id: "b", ratio: 1 }, { id: "wide", ratio: 2, span: 2, col: 0 }];
    expectSeamless(items);
    expect(masonryLayout(items).tiles[0].h).toBe(0.9);
    expect(masonryLayout(items).tiles[1].h).toBeCloseTo(0.9);
  });

  it("survives nonsense in the document", () => {
    expectSeamless([{ id: "a", ratio: NaN }, { id: "b", ratio: -1, span: 9, col: 7 }, { id: "c", col: -3, tall: 0 }, { id: "d", tall: Infinity }]);
  });

  it("has no gap or overlap after any run of moves, resizes, additions and removals", () => {
    let seed = 7;
    const rnd = (): number => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const int = (n: number): number => Math.floor(rnd() * n);
    for (let run = 0; run < 400; run++) {
      let items: GalleryItem[] = Array.from({ length: 1 + int(14) }, (_, i) => ({
        id: `r${i}`, ratio: 0.4 + rnd() * 2.2, ...(rnd() < 0.35 ? { span: 1 + int(4) } : {}), ...(rnd() < 0.3 ? { tall: 0.3 + rnd() * 2 } : {}),
      }));
      for (let step = 0; step < 14; step++) {
        const i = int(items.length);
        const n = items.length;
        const what = int(5);
        if (what === 0) items = moveTile(items, i, int(n + 1), int(4)).items;
        else if (what === 1) items = insertTiles(items, [{ id: `n${run}-${step}`, ratio: 0.5 + rnd() * 2 }], int(n + 1), int(4)).items;
        else if (what === 2 && n > 1) items = removeTile(items, i);
        else if (what === 3) items = resetTile(items, i);
        else {
          const before = items;
          const r = resizeTile(items, i, { ex: (int(3) - 1) as -1 | 0 | 1, ey: (int(3) - 1) as -1 | 0 | 1 }, rnd() * 6 - 3, rnd() * 4 - 2, rnd() < 0.3);
          expect(r.items[r.index].id).toBe(before[i].id);
          items = r.items;
        }
        expect(new Set(ids(items)).size).toBe(items.length);
        expectSeamless(items, `run ${run} step ${step}`);
      }
    }
  });
});

describe("resizing", () => {
  const grid = (): GalleryItem[] => pics(1, 1, 1, 1, 1, 1, 1, 1);

  it("snaps a side to whole columns, and the bottom edge follows the pointer", () => {
    const wide = resizeTile(grid(), 0, { ex: 1, ey: 0 }, 0.7, 0);
    expect(masonryLayout(wide.items).tiles[wide.index]).toMatchObject({ x: 0, y: 0, w: 2 });
    const tall = resizeTile(grid(), 1, { ex: 0, ey: 1 }, 0, 0.35);
    expect(masonryLayout(tall.items).tiles[tall.index]).toMatchObject({ x: 1, w: 1, h: 1.35 });
  });

  it("pushes the neighbour down when it grows over it, staying where it is", () => {
    const r = resizeTile(grid(), 5, { ex: -1, ey: 0 }, -1, 0);
    expect(masonryLayout(r.items).tiles[r.index]).toMatchObject({ x: 0, y: 1, w: 2 });
    const { tiles } = masonryLayout(r.items);
    expect(tiles[ids(r.items).indexOf("p4")].y).toBeCloseTo(tiles[r.index].y + tiles[r.index].h);
    expectSeamless(r.items);
  });

  it("the top edge shares the height with the picture above", () => {
    const r = resizeTile(grid(), 4, { ex: 0, ey: -1 }, 0, -0.25);
    const { tiles, h } = masonryLayout(r.items);
    expect(tiles[ids(r.items).indexOf("p0")].h).toBe(0.75);
    expect(tiles[r.index]).toMatchObject({ y: 0.75, h: 1.25 });
    expect(h).toBe(2);
  });

  it("never shrinks to nothing, and Shift keeps the picture's shape", () => {
    const small = resizeTile(grid(), 0, { ex: 0, ey: 1 }, 0, -5);
    expect(masonryLayout(small.items).tiles[small.index].h).toBe(MASONRY_MIN_H);
    const kept = resizeTile(pics(2, 1, 1, 1), 0, { ex: 1, ey: 1 }, 1, 3, true);
    expect(masonryLayout(kept.items).tiles[kept.index]).toMatchObject({ w: 2, h: 1 });
  });

  it("offers only the edges that can move", () => {
    const one = pics(1);
    expect(tileEdgesAt(one, 0, 0.01, 0.5, 0.05)).toBeNull(); // against the left side
    expect(tileEdgesAt(one, 0, 0.5, 0.01, 0.05)).toBeNull(); // the top of the gallery
    expect(tileEdgesAt(one, 0, 0.99, 0.99, 0.05)).toEqual({ ex: 1, ey: 1 });
    expect(tileEdgesAt(one, 0, 0.5, 0.5, 5)).toBeNull(); // the middle always drags
  });
});

describe("moving", () => {
  it("drops into the column and place under the pointer, leaving the rest alone", () => {
    const items = pics(1, 1, 1, 1, 1, 1, 1, 1);
    const drop = masonryDropAt(items, 2.5, 1.2);
    expect(drop).toMatchObject({ before: 6, col: 2, line: { x: 2, y: 1, w: 1 } });
    const r = moveTile(items, 0, drop.before, drop.col);
    const at = (id: string): number[] => { const t = masonryLayout(r.items).tiles[ids(r.items).indexOf(id)]; return [t.x, t.y]; };
    expect(at("p0")).toEqual([2, 1]);
    expect(at("p6")).toEqual([2, 2]);
    expect(at("p4")).toEqual([0, 0]);
    for (const [id, x, y] of [["p1", 1, 0], ["p5", 1, 1], ["p3", 3, 0], ["p7", 3, 1]] as const) expect(at(id)).toEqual([x, y]);
  });

  it("walks to the picture next door with the arrows", () => {
    const items = pics(1, 1, 1, 1, 1);
    expect(neighborTile(items, 0, "right")).toBe(1);
    expect(neighborTile(items, 0, "down")).toBe(4);
    expect(neighborTile(items, 0, "left")).toBeNull();
  });
});

describe("in a document", () => {
  function setup(opts = { masonry: true }): { store: EditorStore; id: string; gallery: () => NonNullable<ReturnType<typeof read>> } {
    const store = new EditorStore(memory);
    store.newDocument("map");
    store.createGalleryTopic(store.sheet.rootNodeId, opts);
    const id = store.getSnapshot().selection[0];
    const read = () => store.doc.requireNode(id).style.gallery;
    return { store, id, gallery: () => read()! };
  }
  /** Fill it the way an import does, without decoding pictures. */
  function fill(store: EditorStore, id: string, sizes: [number, number][]): void {
    const items = sizes.map(([w, h], i) => {
      store.sheet.attachments.push({ id: `p${i}`, name: `p${i}.png`, w, h, mime: "image/png", bytes: 1 } as never);
      return { id: `p${i}`, caption: `p${i}.png` };
    });
    const node = store.doc.requireNode(id);
    store.setNodeStyle(id, { gallery: { ...node.style.gallery!, items } });
    store.setGalleryLayout(id, {});
  }

  it("is four equal columns from the start, and its box holds the pictures exactly", () => {
    const { store, id } = setup();
    expect(galleryExtent(store.doc.requireNode(id))).toMatchObject({ w: 4 * MASONRY_COL_W, gap: 0, captionH: 0 });
    fill(store, id, [[100, 200], [300, 100], [100, 100], [100, 100], [50, 75]]);
    const n = store.doc.requireNode(id);
    const box = { x: 0, y: 0, ...measureTopic(n) };
    const { cells } = positionedImageSlots(box, n, () => ({ w: 1, h: 1 }));
    const left = Math.min(...cells.map((c) => c.x));
    expect(cells.every((c) => Number.isInteger((c.x - left) / MASONRY_COL_W) && c.w === MASONRY_COL_W)).toBe(true);
    expect(Math.max(...cells.map((c) => c.y + c.h))).toBeLessThanOrEqual(box.h);
    expect(Math.min(...cells.map((c) => c.y))).toBeGreaterThanOrEqual(0);
  });

  it("moves and resizes in one undo step each, with the selection on the picture", () => {
    const { store, id, gallery } = setup();
    fill(store, id, [[1, 1], [1, 1], [1, 1], [1, 1], [1, 1]]);
    const start = JSON.stringify(gallery());
    store.selectGalleryCell(id, 0);
    store.moveGalleryCellTo(id, 0, id, 5, 3);
    const sel = store.getSnapshot().gallerySel!;
    expect(gallery().items[sel.index]).toMatchObject({ id: "p0", col: 3 });
    store.undo();
    expect(JSON.stringify(gallery())).toBe(start);

    for (const dy of [0.1, 0.2, 0.4]) {
      const r = resizeTile(JSON.parse(start).items, 1, { ex: 1, ey: 1 }, 1, dy);
      store.setGalleryTileDraft(id, r.items, r.index);
    }
    store.commitGalleryTile(id);
    expect(gallery().items[store.getSnapshot().gallerySel!.index]).toMatchObject({ id: "p1", span: 2, tall: 1.4 });
    store.resetGalleryTile(id, store.getSnapshot().gallerySel!.index);
    expect(gallery().items.find((i) => i.id === "p1")!.tall).toBeUndefined();
    store.undo();
    store.undo();
    expect(JSON.stringify(gallery())).toBe(start);
  });

  it("stays a gallery when emptied, and converts to a grid and back keeping the captions", () => {
    const { store, id, gallery } = setup();
    fill(store, id, [[2, 1], [1, 2]]);
    store.setGalleryMasonry(id, false);
    expect(gallery()).toEqual({ items: [{ id: "p0", caption: "p0.png" }, { id: "p1", caption: "p1.png" }] });
    store.setGalleryMasonry(id, true);
    expect(gallery().items.map((i) => i.ratio)).toEqual([2, 0.5]);
    store.removeGalleryItem(id, 0);
    store.removeGalleryItem(id, 0);
    expect(gallery()).toMatchObject({ masonry: true, items: [] });
  });

  it("trades pictures with a grid gallery and a chart", () => {
    const { store, id, gallery } = setup();
    fill(store, id, [[2, 1], [1, 1], [1, 2]]);
    store.createGalleryTopic(store.sheet.rootNodeId);
    const plain = store.getSnapshot().selection[0];
    store.moveGalleryCellTo(id, 0, plain, 0);
    expect(store.doc.requireNode(plain).style.gallery!.items).toEqual([{ id: "p0", caption: "p0.png" }]);
    expect(ids(gallery().items)).toEqual(["p1", "p2"]);
    store.moveGalleryCellTo(plain, 0, id, 0, 2);
    expect(gallery().items.find((i) => i.id === "p0")).toMatchObject({ ratio: 2, col: 2 });

    store.createChartTopic(store.sheet.rootNodeId);
    const chart = store.getSnapshot().selection[0];
    const from = gallery().items.findIndex((i) => i.id === "p2");
    store.moveGalleryCellTo(id, from, chart, 1);
    expect(store.doc.requireNode(chart).style.gallery!.items[1]).toEqual({ id: "p2", caption: "p2.png" });
    store.moveGalleryCellTo(chart, 1, id, gallery().items.length, 0);
    expect(gallery().items.find((i) => i.id === "p2")).toMatchObject({ ratio: 0.5, col: 0 });
    expectSeamless(gallery().items);
  });
});
