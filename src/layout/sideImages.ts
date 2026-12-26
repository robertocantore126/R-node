/**
 * Pictures hung on the OUTSIDE of a topic's border (Style.sideImages).
 *
 * One geometry for the layout, the canvas, the hit tests and both exports: a
 * picture touches the border from outside, slides along it (`at`), and never
 * overlaps another one on the same side. Where one sits on the point a
 * connector reaches, the connector ends at the picture's outer edge and the
 * layout moves the topic away by the picture's depth, so the line stays whole.
 */
import { freeformOwner } from "../core/freeform";
import { sideImages } from "../core/sideImages";
import type { ImageSlot, MindNode, Sheet, SideImage } from "../core/types";

export type ResolveImage = ((id: string) => { w: number; h: number } | null) | null | undefined;
interface Box { x: number; y: number; w: number; h: number }
export interface Outsets { left: number; right: number; top: number; bottom: number }

/** The longer edge of a picture just hung on a border, map units. */
export const SIDE_IMAGE_SIZE = 72;
export const SIDE_IMAGE_MIN = 24;
export const SIDE_IMAGE_MAX = 400;
/** Between two pictures on one side. */
const SIDE_IMAGE_GAP = 4;
/** What a picture must leave between itself and the next column of topics. */
export const SIDE_IMAGE_CLEAR = 8;

const NONE: Outsets = Object.freeze({ left: 0, right: 0, top: 0, bottom: 0 });

/** Map topics take side pictures; diagrams, canvases, their items, grids and chart notes do not. */
export function canHaveSideImages(sheet: Sheet, id: string): boolean {
  const st = sheet.structure.structureType;
  if (st === "diagram" || st === "freeform") return false;
  const n = sheet.nodes[id];
  if (!n || n.style.freeform || n.style.chartNote || n.style.gallery) return false;
  return !freeformOwner(sheet, id);
}

/** Display width of a new side picture: its longer edge is SIDE_IMAGE_SIZE. */
export function defaultSideWidth(w: number, h: number): number {
  if (!(w > 0) || !(h > 0)) return SIDE_IMAGE_SIZE;
  return Math.max(SIDE_IMAGE_MIN, Math.round(w >= h ? SIDE_IMAGE_SIZE : (SIDE_IMAGE_SIZE * w) / h));
}

export interface SideRect extends Box {
  /** Position in `sideImages(node.style)`. */
  index: number;
  item: SideImage;
}

/** Where each side picture lies, world units. */
export function sideImageRects(box: Box, n: MindNode, resolve: ResolveImage): SideRect[] {
  if (!n.style.sideImages || !resolve) return [];
  const all = sideImages(n.style).map((item, index) => {
    const att = resolve(item.id);
    return { item, index, w: item.w, h: att && att.w > 0 ? (item.w * att.h) / att.w : item.w };
  });
  const out: SideRect[] = [];
  for (const side of ["top", "right", "bottom", "left"] as const) {
    const row = all.filter((s) => s.item.side === side);
    if (row.length === 0) continue;
    const upright = side === "left" || side === "right";
    const len = upright ? box.h : box.w;
    const long = (s: { w: number; h: number }): number => (upright ? s.h : s.w);
    row.sort((a, b) => a.item.at - b.item.at || a.index - b.index);
    const total = row.reduce((t, s) => t + long(s), 0) + SIDE_IMAGE_GAP * (row.length - 1);
    // Longer than the side: they may hang past both ends, so that a big
    // picture can still slide along a small topic.
    const fits = total <= len;
    const lo = fits ? 0 : Math.min(-long(row[0]) / 2, (len - total) / 2);
    const hi = fits ? len : Math.max(len + long(row[row.length - 1]) / 2, (len + total) / 2);
    const starts: number[] = [];
    let cursor = lo;
    for (const s of row) {
      const start = Math.max(cursor, s.item.at * len - long(s) / 2);
      starts.push(start);
      cursor = start + long(s) + SIDE_IMAGE_GAP;
    }
    let end = hi;
    for (let i = row.length - 1; i >= 0; i--) {
      starts[i] = Math.min(starts[i], end - long(row[i]));
      end = starts[i] - SIDE_IMAGE_GAP;
    }
    row.forEach((s, i) => {
      out.push({
        index: s.index, item: s.item, w: s.w, h: s.h,
        x: side === "left" ? box.x - s.w : side === "right" ? box.x + box.w : box.x + starts[i],
        y: side === "top" ? box.y - s.h : side === "bottom" ? box.y + box.h : box.y + starts[i],
      });
    });
  }
  return out;
}

/** Where one more picture of this size would hang (others there will make room). */
export function sideDropRect(box: Box, side: ImageSlot, at: number, w: number, h: number): Box {
  const upright = side === "left" || side === "right";
  const len = upright ? box.h : box.w, long = upright ? h : w;
  const start = long > len ? at * len - long / 2 : Math.max(0, Math.min(len - long, at * len - long / 2));
  return {
    x: side === "left" ? box.x - w : side === "right" ? box.x + box.w : box.x + start,
    y: side === "top" ? box.y - h : side === "bottom" ? box.y + box.h : box.y + start,
    w, h,
  };
}

/** How far the side pictures reach past the box on each side. */
export function sideOutsets(size: { w: number; h: number }, n: MindNode, resolve: ResolveImage): Outsets {
  const rects = sideImageRects({ x: 0, y: 0, w: size.w, h: size.h }, n, resolve);
  if (rects.length === 0) return NONE;
  const o = { left: 0, right: 0, top: 0, bottom: 0 };
  for (const r of rects) {
    o.left = Math.max(o.left, -r.x);
    o.top = Math.max(o.top, -r.y);
    o.right = Math.max(o.right, r.x + r.w - size.w);
    o.bottom = Math.max(o.bottom, r.y + r.h - size.h);
  }
  return o;
}

/** Room kept beside a connector's end, so a thick line is not half covered. */
const CONNECTOR_CLEAR = 5;

/**
 * Depth of the picture lying on each side's middle, where connectors reach the
 * box; 0 where the middle is free. The connector starts that far out.
 */
export function connectorCovers(size: { w: number; h: number }, n: MindNode, resolve: ResolveImage): Outsets {
  const rects = sideImageRects({ x: 0, y: 0, w: size.w, h: size.h }, n, resolve);
  if (rects.length === 0) return NONE;
  const o = { left: 0, right: 0, top: 0, bottom: 0 };
  for (const r of rects) {
    const side = r.item.side;
    const upright = side === "left" || side === "right";
    const mid = upright ? size.h / 2 : size.w / 2;
    const from = upright ? r.y : r.x, to = from + (upright ? r.h : r.w);
    if (mid > from - CONNECTOR_CLEAR && mid < to + CONNECTOR_CLEAR) o[side] = Math.max(o[side], upright ? r.w : r.h);
  }
  return o;
}

/** A placed topic's box as its connectors see it: each side's middle moved out. */
export function connectorBox(p: Box & { node: MindNode }, resolve: ResolveImage): Outsets {
  return p.node.style.sideImages ? connectorCovers(p, p.node, resolve) : NONE;
}

/** The box plus its side pictures. */
export function withSideImages<T extends Box>(box: T, n: MindNode, resolve: ResolveImage): Box {
  if (!n.style.sideImages) return box;
  const o = sideOutsets(box, n, resolve);
  return { x: box.x - o.left, y: box.y - o.top, w: box.w + o.left + o.right, h: box.h + o.top + o.bottom };
}

export interface BorderSpot { side: ImageSlot; at: number; /** Outside is positive, inside negative. */ distance: number }

/** The border spot nearest to a point: which side, how far along it, how far off. */
export function nearestBorderSpot(box: Box, x: number, y: number): BorderSpot {
  const off: Record<ImageSlot, number> = { left: box.x - x, right: x - box.x - box.w, top: box.y - y, bottom: y - box.y - box.h };
  let side: ImageSlot = "left";
  for (const s of ["right", "top", "bottom"] as const) if (off[s] > off[side]) side = s;
  const t = side === "left" || side === "right" ? (y - box.y) / box.h : (x - box.x) / box.w;
  const dx = Math.max(0, off.left, off.right), dy = Math.max(0, off.top, off.bottom);
  return { side, at: Math.max(0, Math.min(1, t)), distance: dx > 0 || dy > 0 ? Math.hypot(dx, dy) : off[side] };
}
