/**
 * Where a topic's pen strokes are measured from. One answer for the pen, the
 * eraser, the canvas and both exports.
 *
 * A freeform canvas: its top-left corner. A map topic: the top of its text
 * column — its middle, or its left edge for left-aligned text — so a mark
 * stays on its word when the box grows or a picture is put in it.
 */
import { inkBounds, inkStrokes } from "../core/ink";
import type { MindNode } from "../core/types";
import { slotSizes, textInsets, TEXT_INSET } from "./measure";
import type { Outsets, ResolveImage } from "./sideImages";

export function inkOrigin(box: { x: number; y: number; w: number; h: number }, n: MindNode, resolve: ResolveImage): { x: number; y: number } {
  if (n.style.freeform) return { x: box.x, y: box.y };
  const pad = n.style.padding ?? 10;
  const slots = slotSizes(n, resolve);
  const insets = textInsets(slots);
  const left = box.x + pad + insets.left;
  const column = box.w - pad * 2 - TEXT_INSET - insets.left - insets.right;
  return { x: n.style.align === "left" ? left : left + column / 2, y: box.y + pad + insets.top };
}

/** How far a topic's strokes reach past its box on each side. */
export function inkOutsets(size: { w: number; h: number }, n: MindNode, resolve: ResolveImage): Outsets {
  const o = { left: 0, right: 0, top: 0, bottom: 0 };
  const at = inkOrigin({ x: 0, y: 0, w: size.w, h: size.h }, n, resolve);
  for (const s of inkStrokes(n.style)) {
    const b = inkBounds(s);
    o.left = Math.max(o.left, -(at.x + b.minX));
    o.top = Math.max(o.top, -(at.y + b.minY));
    o.right = Math.max(o.right, at.x + b.maxX - size.w);
    o.bottom = Math.max(o.bottom, at.y + b.maxY - size.h);
  }
  return o;
}

/** The box with everything drawn past its border: side pictures and strokes. */
export function drawnOutsets(size: { w: number; h: number }, n: MindNode, resolve: ResolveImage, sides: Outsets | null): Outsets | undefined {
  const ink = !n.style.freeform && n.style.ink?.length ? inkOutsets(size, n, resolve) : null;
  if (!sides || !ink) return sides ?? ink ?? undefined;
  return {
    left: Math.max(sides.left, ink.left), right: Math.max(sides.right, ink.right),
    top: Math.max(sides.top, ink.top), bottom: Math.max(sides.bottom, ink.bottom),
  };
}
