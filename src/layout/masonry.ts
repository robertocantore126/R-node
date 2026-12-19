/**
 * The seamless gallery (`Style.gallery.masonry`): four columns of one fixed
 * width, pictures at their own proportions, and no space between them.
 *
 * Everything here is in COLUMN UNITS (one column is 1 wide), so the layout
 * does not depend on the column width, and everything is derived from the
 * items alone: the measure, the canvas and both exports get one answer.
 *
 * Each item keeps its column once the gallery has been edited (`freeze`).
 * Choosing the shortest column on every layout would send pictures jumping to
 * other columns whenever one above them changed height.
 */
import type { GalleryItem } from "../core/types";

export const MASONRY_COLS = 4;
/** Column width in world units when `Style.gallery.cellW` says nothing. */
export const MASONRY_COL_W = 160;
/** Height of the board a gallery with no pictures yet shows, in columns. */
export const MASONRY_EMPTY_H = 1.25;
/** Height limits of one picture, in columns. */
export const MASONRY_MIN_H = 0.2;
const MAX_H = 24;
/** Overlap painted under a neighbour in the exports, in world units: viewers
 *  antialias two touching edges into a hairline. */
export const MASONRY_BLEED = 0.5;
/** How much of its height an unsized picture may lose to meet a wide one. */
const MAX_SHRINK = 0.3;
const EPS = 1e-6;

export interface MasonryTile {
  x: number;
  y: number;
  w: number;
  h: number;
  /** The column the item was placed in. `x` differs from it only when the tile
   *  was widened to the left to close a hole. */
  col: number;
}

export interface MasonryLayout {
  /** One per item, same order. */
  tiles: MasonryTile[];
  /** Bottom of the longest column. */
  h: number;
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const finite = (v: number | undefined): v is number => typeof v === "number" && Number.isFinite(v);

export function tileSpan(it: GalleryItem): number {
  return finite(it.span) ? clamp(Math.round(it.span), 1, MASONRY_COLS) : 1;
}

function tileHeight(it: GalleryItem): number {
  const natural = tileSpan(it) / (finite(it.ratio) && it.ratio > 0 ? it.ratio : 1);
  return clamp(finite(it.tall) ? it.tall : natural, MASONRY_MIN_H, MAX_H);
}

// Item lists are replaced on every edit, never changed in place.
const layouts = new WeakMap<readonly GalleryItem[], MasonryLayout>();

export function masonryLayout(items: readonly GalleryItem[]): MasonryLayout {
  let hit = layouts.get(items);
  if (!hit) layouts.set(items, (hit = compute(items)));
  return hit;
}

function compute(items: readonly GalleryItem[]): MasonryLayout {
  const tiles: MasonryTile[] = [];
  /** Tile indices of each column, top to bottom. */
  const cols: number[][] = Array.from({ length: MASONRY_COLS }, () => []);
  const bottom = (c: number): number => {
    const last = cols[c][cols[c].length - 1];
    return last === undefined ? 0 : tiles[last].y + tiles[last].h;
  };

  for (const it of items) {
    const span = tileSpan(it);
    const col = finite(it.col) ? clamp(Math.round(it.col), 0, MASONRY_COLS - span) : shortest(bottom, span);
    const y = span === 1 ? bottom(col) : level(tiles, items, cols, bottom, col, span);
    const i = tiles.push({ x: col, y, w: span, h: tileHeight(it), col }) - 1;
    for (let c = col; c < col + span; c++) cols[c].push(i);
  }
  return { tiles, h: Math.max(0, ...cols.map((_, c) => bottom(c))) };
}

/** The leftmost run of `span` columns whose longest one is shortest. */
function shortest(bottom: (c: number) => number, span: number): number {
  let best = 0;
  let bestY = Infinity;
  for (let c = 0; c + span <= MASONRY_COLS; c++) {
    let y = 0;
    for (let k = c; k < c + span; k++) y = Math.max(y, bottom(k));
    if (y < bestY - EPS) [best, bestY] = [c, y];
  }
  return best;
}

/**
 * Bring the columns under a wide picture to one height, so that it leaves no
 * hole, and return that height.
 *
 * The pictures above it stretch or shrink a little (they are cropped to fill,
 * so nothing distorts). Those the user sized keep their size if they can. A
 * column that ends in a wide picture with other pictures already under its
 * other columns cannot move; the picture beside the hole widens over it.
 */
function level(
  tiles: MasonryTile[],
  items: readonly GalleryItem[],
  cols: number[][],
  bottom: (c: number) => number,
  col: number,
  span: number,
): number {
  const under = Array.from({ length: span }, (_, k) => col + k);
  const lastOf = (c: number): number | undefined => cols[c][cols[c].length - 1];

  /** The stack of equally wide tiles at the foot of a column, or null when the
   *  foot cannot move. */
  const stack = (c: number): number[] | null => {
    const last = lastOf(c);
    if (last === undefined) return null;
    const t = tiles[last];
    for (let k = t.x; k < t.x + t.w; k++) if (lastOf(k) !== last) return null;
    const out: number[] = [];
    for (let k = cols[c].length - 1; k >= 0; k--) {
      const u = tiles[cols[c][k]];
      if (u.x !== t.x || u.w !== t.w) break;
      out.unshift(cols[c][k]);
    }
    return out;
  };
  const flexible = (s: number[]): number[] => {
    const free = s.filter((i) => !finite(items[i].tall));
    return free.length > 0 ? free : s;
  };
  const sum = (s: number[]): number => s.reduce((a, i) => a + tiles[i].h, 0);

  // Each pass fills one hole down to the next tile edge, so this ends.
  for (;;) {
    const feet = under.map((c) => ({ c, y: bottom(c), s: stack(c) }));
    const y0 = feet[0].y;
    if (feet.every((f) => Math.abs(f.y - y0) < EPS)) return y0;

    const sized = (f: { s: number[] | null }): boolean => !!f.s && f.s.every((i) => finite(items[i].tall));
    const floor = Math.max(...feet.map((f) => (!f.s || sized(f) ? f.y : f.y - MAX_SHRINK * sum(flexible(f.s)))));
    const fixed = feet.filter((f) => !f.s || sized(f)).map((f) => f.y);
    const mean = feet.reduce((a, f) => a + f.y, 0) / feet.length;
    const y = Math.max(floor, fixed.length > 0 ? Math.max(...fixed) : mean);

    const stuck = feet.filter((f) => !f.s && f.y < y - EPS).sort((a, b) => a.y - b.y)[0];
    if (stuck) {
      widenOver(tiles, cols, bottom, stuck.c);
      continue;
    }
    for (const f of feet) {
      const now = bottom(f.c);
      // A wide tile shared by two of these columns was settled by the first.
      if (!f.s || Math.abs(now - y) < EPS) continue;
      const part = flexible(f.s);
      const k = 1 + (y - now) / sum(part);
      for (const i of part) tiles[i].h *= k;
      for (let n = 1; n < f.s.length; n++) tiles[f.s[n]].y = tiles[f.s[n - 1]].y + tiles[f.s[n - 1]].h;
    }
    return y;
  }
}

/** Close the hole at the foot of column `c` with the tiles next to it. */
function widenOver(tiles: MasonryTile[], cols: number[][], bottom: (c: number) => number, c: number): void {
  const from = bottom(c);
  const last = cols[c][cols[c].length - 1];
  // The nearest column that goes on below the hole: under the same wide tile,
  // or, for an empty column, the nearest one with anything in it.
  let d = -1;
  for (let k = 0; k < MASONRY_COLS; k++) {
    const sharesTop = last === undefined || (k >= tiles[last].x && k < tiles[last].x + tiles[last].w);
    if (k !== c && sharesTop && bottom(k) > from + EPS && (d < 0 || Math.abs(k - c) < Math.abs(d - c))) d = k;
  }
  const beside = cols[d].filter((i) => tiles[i].y >= from - EPS);
  const lo = Math.min(c, d);
  const hi = Math.max(c, d);
  for (const i of beside) {
    const t = tiles[i];
    const right = Math.max(t.x + t.w, hi + 1);
    t.x = Math.min(t.x, lo);
    t.w = right - t.x;
  }
  for (let k = lo; k <= hi; k++) if (k !== d) cols[k].push(...beside);
}

// ---------------------------------------------------------------------------
// Edits. Pure: each returns a new list, and where the edited picture ended up.
// ---------------------------------------------------------------------------

export interface MasonryEdit {
  items: GalleryItem[];
  index: number;
}

/** Item indices from top to bottom, then left to right. */
function readingOrder(items: readonly GalleryItem[]): number[] {
  const { tiles } = masonryLayout(items);
  return items.map((_, i) => i).sort((a, b) => tiles[a].y - tiles[b].y || tiles[a].x - tiles[b].x || a - b);
}

const pinned = (items: readonly GalleryItem[], i: number): GalleryItem => ({ ...items[i], col: masonryLayout(items).tiles[i].col });

/** A cell without the place and size it had in a seamless gallery. */
export function withoutTile(it: GalleryItem): GalleryItem {
  const { ratio: _r, col: _c, span: _s, tall: _t, ...rest } = it;
  return rest;
}

export function removeTile(items: readonly GalleryItem[], index: number): GalleryItem[] {
  return items.map((_, i) => pinned(items, i)).filter((_, i) => i !== index);
}

/** Put new cells before item `before` (or last, when it is the list's
 *  length). The first goes in column `col`; the rest find their own. */
export function insertTiles(items: readonly GalleryItem[], added: GalleryItem[], before: number, col?: number): MasonryEdit {
  const order = readingOrder(items);
  const at = before < items.length ? order.indexOf(before) : order.length;
  const out = order.map((i) => pinned(items, i));
  out.splice(at, 0, ...added.map((it, k) => (k === 0 && col !== undefined ? { ...it, col } : it)));
  return { items: out, index: at };
}

export function moveTile(items: readonly GalleryItem[], index: number, before: number, col: number): MasonryEdit {
  if (before === index) return { items: [...items], index };
  const order = readingOrder(items).filter((i) => i !== index);
  const at = before < items.length ? order.indexOf(before) : order.length;
  const out = order.map((i) => pinned(items, i));
  out.splice(at, 0, { ...items[index], col });
  return { items: out, index: at };
}

/** Which sides of a tile are being dragged: -1 left/top, 1 right/bottom. */
export interface TileEdges {
  ex: -1 | 0 | 1;
  ey: -1 | 0 | 1;
}

/**
 * The edges of tile `index` within `tol` of a point, or null. Only edges that
 * can move answer: not the outer side of a one-column tile, nor the top of the
 * gallery. `tol` is capped so a small tile keeps a middle to drag it by.
 */
export function tileEdgesAt(items: readonly GalleryItem[], index: number, px: number, py: number, tol: number): TileEdges | null {
  const t = masonryLayout(items).tiles[index];
  if (!t) return null;
  const tx = Math.min(tol, t.w / 4);
  const ty = Math.min(tol, t.h / 4);
  const left = px - t.x <= tx && (t.x > 0 || t.w > 1);
  const right = t.x + t.w - px <= tx && (t.x + t.w < MASONRY_COLS || t.w > 1);
  const ex = left ? -1 : right ? 1 : 0;
  const ey = py - t.y <= ty && t.y > EPS ? -1 : t.y + t.h - py <= ty ? 1 : 0;
  return ex || ey ? { ex, ey } : null;
}

/**
 * Resize a tile by dragging its edges `dx`, `dy` from where they started.
 *
 * Sideways it snaps to whole columns, because the columns never change width.
 * The bottom edge moves freely. The top edge is a splitter: the tile above
 * gives or takes the height, and this one's bottom stays where it is. With
 * `keepShape` the height follows the picture's own proportions instead.
 */
export function resizeTile(
  items: readonly GalleryItem[],
  index: number,
  edges: TileEdges,
  dx: number,
  dy: number,
  keepShape = false,
): MasonryEdit {
  const { tiles } = masonryLayout(items);
  const t = tiles[index];
  const next = items.map((_, i) => pinned(items, i));
  let x = t.x;
  let right = t.x + t.w;
  if (edges.ex < 0) x = clamp(Math.round(t.x + dx), 0, right - 1);
  if (edges.ex > 0) right = clamp(Math.round(right + dx), t.x + 1, MASONRY_COLS);
  if (edges.ex !== 0) next[index] = { ...next[index], col: x, span: right - x };

  if (keepShape && edges.ex !== 0) {
    const { tall: _t, ...rest } = next[index];
    next[index] = rest;
  } else if (edges.ey > 0 && dy !== 0) {
    next[index].tall = clamp(t.h + dy, MASONRY_MIN_H, MAX_H);
  } else if (edges.ey < 0 && dy !== 0) {
    const above = tiles.findIndex((u) => Math.abs(u.y + u.h - t.y) < EPS && u.x < t.x + t.w && u.x + u.w > t.x);
    if (above >= 0) {
      const d = clamp(dy, MASONRY_MIN_H - tiles[above].h, t.h - MASONRY_MIN_H);
      next[above].tall = tiles[above].h + d;
      next[index].tall = t.h - d;
    }
  }

  // A tile that grew over a neighbour pushes it down rather than dropping
  // below it: whatever sits level with it in the new columns comes after it.
  const order = readingOrder(items);
  const gained = (u: MasonryTile): boolean =>
    u.x < right && u.x + u.w > x && !(u.x < t.x + t.w && u.x + u.w > t.x) && u.y + u.h / 2 > t.y;
  const at = order.indexOf(index);
  const pushed = order.slice(0, at).filter((i) => gained(tiles[i]));
  const final = [...order.slice(0, at).filter((i) => !pushed.includes(i)), index, ...pushed, ...order.slice(at + 1)];
  return { items: final.map((i) => next[i]), index: final.indexOf(index) };
}

/** Give a picture back its own proportions at its current width. */
export function resetTile(items: readonly GalleryItem[], index: number): GalleryItem[] {
  return items.map((_, i) => {
    const { tall, ...rest } = pinned(items, i);
    return i === index || tall === undefined ? rest : { ...rest, tall };
  });
}

/** Where a drop lands, with the line to draw for it (column units). */
export interface MasonryDrop {
  before: number;
  col: number;
  line: { x: number; y: number; w: number };
}

export function masonryDropAt(items: readonly GalleryItem[], px: number, py: number, span = 1): MasonryDrop {
  const { tiles } = masonryLayout(items);
  const col = clamp(Math.round(px - span / 2), 0, MASONRY_COLS - span);
  const c = clamp(Math.floor(px), 0, MASONRY_COLS - 1);
  const column = tiles
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => t.x <= c && t.x + t.w > c)
    .sort((a, b) => a.t.y - b.t.y);
  const next = column.find(({ t }) => py < t.y + t.h / 2);
  const foot = column[column.length - 1]?.t;
  return { before: next ? next.i : items.length, col, line: { x: col, y: next ? next.t.y : foot ? foot.y + foot.h : 0, w: span } };
}

/** The tile next to `index` in a direction, or null at the edge. */
export function neighborTile(items: readonly GalleryItem[], index: number, dir: "up" | "down" | "left" | "right"): number | null {
  const { tiles } = masonryLayout(items);
  const t = tiles[index];
  if (!t) return null;
  const px = dir === "left" ? t.x - 0.01 : dir === "right" ? t.x + t.w + 0.01 : t.x + 0.5;
  const py = dir === "up" ? t.y - 0.01 : dir === "down" ? t.y + t.h + 0.01 : t.y + Math.min(t.h, 1) / 2;
  const i = tiles.findIndex((u) => px >= u.x && px < u.x + u.w && py >= u.y && py < u.y + u.h);
  return i < 0 ? null : i;
}
