/**
 * Gravitating topics (Style.orbit): children that sit on their parent's box
 * instead of in its branch, like stickers on a card. A child becomes one when
 * it is dragged into its own parent; dropping it next to another topic makes
 * it an ordinary child again.
 */
import { freeformOwner } from "./freeform";
import type { MindNode, Sheet } from "./types";

/** The most of a gravitating topic that may lie outside its parent, per axis. */
export const ORBIT_MAX_OUT = 2 / 3;

/** Whether the topic gravitates around its parent (the layout honours it). */
export function isOrbit(sheet: Sheet, node: MindNode): boolean {
  return !!node.style.orbit && canOrbit(sheet, node.id);
}

/**
 * Whether this topic may gravitate around its parent: a mind map or tree
 * topic with a parent. Diagrams, freeform canvases (whose items are free
 * anyway) and chart notes keep their own placement rules.
 */
export function canOrbit(sheet: Sheet, id: string): boolean {
  const st = sheet.structure.structureType;
  if (st === "diagram" || st === "freeform") return false;
  const n = sheet.nodes[id];
  const parent = n?.parentId ? sheet.nodes[n.parentId] : undefined;
  if (!n || !parent) return false;
  if (n.style.chartNote || n.style.freeform || parent.style.freeform) return false;
  return !freeformOwner(sheet, id);
}

/**
 * The offset (top-left relative to the parent's top-left) kept within reach:
 * at least 1/3 of the topic overlaps the parent on each axis.
 */
export function clampOrbit(
  at: { x: number; y: number },
  parent: { w: number; h: number },
  self: { w: number; h: number },
): { x: number; y: number } {
  const clamp = (v: number, lo: number, hi: number): number => Math.round(Math.min(Math.max(v, lo), Math.max(lo, hi)));
  return {
    x: clamp(at.x, -self.w * ORBIT_MAX_OUT, parent.w - self.w * (1 - ORBIT_MAX_OUT)),
    y: clamp(at.y, -self.h * ORBIT_MAX_OUT, parent.h - self.h * (1 - ORBIT_MAX_OUT)),
  };
}
