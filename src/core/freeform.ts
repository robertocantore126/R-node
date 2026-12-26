import type { MindNode, Sheet, Style, TextRun, TopicShape } from "./types";
import { inkBounds, inkStrokes } from "./ink";
export const FREEFORM_HEADER = 36;
export const FREEFORM_PADDING = 16;

/** The base shapes the double-click picker offers in a canvas (draw.io style). */
export type FreeformShape = Extract<
  TopicShape,
  "rect" | "rounded" | "capsule" | "circle" | "diamond" | "hexagon" | "ellipse" | "cylinder" | "document" | "parallelogram" | "triangle" | "process" | "note" | "actor"
  | "trapezoid" | "manualInput" | "delay" | "offPage" | "internalStorage" | "multiDocument"
  | "step" | "arrowRight" | "doubleArrow" | "cross" | "star" | "octagon" | "cube" | "callout" | "cloud"
>;
export const FREEFORM_SHAPES: { shape: FreeformShape; label: string }[] = [
  { shape: "rect", label: "Rectangle" },
  { shape: "rounded", label: "Rounded" },
  { shape: "capsule", label: "Capsule (start / end)" },
  { shape: "circle", label: "Circle" },
  { shape: "ellipse", label: "Ellipse" },
  { shape: "diamond", label: "Diamond (decision)" },
  { shape: "hexagon", label: "Hexagon" },
  { shape: "parallelogram", label: "Data (parallelogram)" },
  { shape: "process", label: "Process" },
  { shape: "document", label: "Document" },
  { shape: "cylinder", label: "Database" },
  { shape: "triangle", label: "Triangle" },
  { shape: "note", label: "Note" },
  { shape: "actor", label: "Actor (person)" },
  { shape: "trapezoid", label: "Manual operation (trapezoid)" },
  { shape: "manualInput", label: "Manual input" },
  { shape: "delay", label: "Delay" },
  { shape: "offPage", label: "Off-page connector" },
  { shape: "internalStorage", label: "Internal storage" },
  { shape: "multiDocument", label: "Multiple documents" },
  { shape: "step", label: "Step (chevron)" },
  { shape: "arrowRight", label: "Arrow" },
  { shape: "doubleArrow", label: "Double arrow" },
  { shape: "cross", label: "Cross" },
  { shape: "star", label: "Star" },
  { shape: "octagon", label: "Octagon (stop)" },
  { shape: "cube", label: "Cube" },
  { shape: "callout", label: "Callout" },
  { shape: "cloud", label: "Cloud" },
];
/** Starting box of each shape; the user resizes it like any item. */
export const FREEFORM_SHAPE_SIZES: Record<FreeformShape, { w: number; h: number }> = {
  rect: { w: 120, h: 60 },
  rounded: { w: 120, h: 60 },
  capsule: { w: 120, h: 48 },
  circle: { w: 80, h: 80 },
  diamond: { w: 120, h: 80 },
  hexagon: { w: 120, h: 70 },
  ellipse: { w: 120, h: 70 },
  cylinder: { w: 70, h: 90 },
  document: { w: 120, h: 70 },
  parallelogram: { w: 130, h: 60 },
  triangle: { w: 90, h: 80 },
  process: { w: 130, h: 60 },
  note: { w: 110, h: 80 },
  actor: { w: 60, h: 100 },
  trapezoid: { w: 130, h: 60 },
  manualInput: { w: 120, h: 60 },
  delay: { w: 120, h: 60 },
  offPage: { w: 80, h: 80 },
  internalStorage: { w: 90, h: 80 },
  multiDocument: { w: 130, h: 80 },
  step: { w: 130, h: 60 },
  arrowRight: { w: 130, h: 60 },
  doubleArrow: { w: 150, h: 60 },
  cross: { w: 80, h: 80 },
  star: { w: 90, h: 90 },
  octagon: { w: 90, h: 90 },
  cube: { w: 110, h: 90 },
  callout: { w: 130, h: 80 },
  cloud: { w: 140, h: 90 },
};
/**
 * A picture item of a freeform canvas: one image, no text, no grid. It is the
 * picture itself — no padding, no frame — so its box IS the image, and its
 * handles transform the image directly instead of a node holding it.
 * A drawn shape (a diagram rect, ellipse...) holding a picture is not one,
 * even with no text yet: it keeps its outline with the picture inside.
 */
export function isBarePicture(node: MindNode): boolean {
  const s = node.style;
  return !!s.image && !!s.freeformPosition && !s.imageBottom && !s.imageLeft && !s.imageRight
    && (s.shape === undefined || s.shape === "none")
    && !s.gallery && !s.code && !s.freeform && !s.chartNote && node.title.trim() === "";
}

/** Smallest font size a free-transform drag shrinks text to; past it the text squashes instead. */
export const FREE_TRANSFORM_MIN_FONT = 2;

/**
 * Whether an item uses Photoshop-style free transform: resizing scales and
 * stretches its text with the box. Only items of a freeform canvas can; there,
 * text and shapes default to it (Style.freeTransform: false turns it off), while
 * pictures, frames, notes, code and nested canvases never do.
 */
export function isFreeTransform(sheet: Sheet, node: MindNode): boolean {
  const s = node.style;
  if (s.freeform || s.container || s.chartNote || s.code || !freeformOwner(sheet, node.id)) return false;
  if (s.freeTransform !== undefined) return s.freeTransform;
  return !s.frame && (!s.image || isBarePicture(node));
}

/**
 * Whether a mind-map topic (one NOT inside a freeform canvas, whose items use
 * isFreeTransform) can be free-transformed by Ctrl+dragging its box edges:
 * the same rules as canvas items. Text topics can; pictures, frames, code,
 * galleries/charts, notes and canvases cannot; Style.freeTransform overrides.
 */
export function isTopicFreeTransform(sheet: Sheet, node: MindNode): boolean {
  const s = node.style;
  if (s.freeform || s.container || s.chartNote || s.code || s.gallery || freeformOwner(sheet, node.id)) return false;
  if (s.freeTransform !== undefined) return s.freeTransform;
  return !s.frame && !s.image;
}

/**
 * Photoshop-style free transform of a box measured w0 x h0 by (fx, fy). The
 * even part of the scale goes into the font size (and padding, run sizes) -
 * what the Inspector shows and what later typing uses - and only the uneven
 * part stays a stretch (textScaleX/Y), so one of the two is always 1 and no
 * factor caps how far a drag can go. A fixed box (width AND height set: a
 * diagram shape) stores its STRETCHED size, any other box its unstretched one
 * (measureTopic multiplies that by textScaleX/Y).
 */
export function freeTransformStyle(style: Style, runs: TextRun[] | undefined, w0: number, h0: number, fx: number, fy: number): { style: Style; runs: TextRun[] | undefined } {
  const fixedBox = !!style.width && !!style.height;
  const baseFont = style.fontSize ?? 14;
  const tx = (style.textScaleX ?? 1) * fx, ty = (style.textScaleY ?? 1) * fy;
  // Below the smallest glyph the even part stays a squash instead.
  const fontSize = Math.max(FREE_TRANSFORM_MIN_FONT, Math.round(baseFont * Math.min(tx, ty) * 10) / 10);
  const u = fontSize / baseFont; // the even scale actually applied, from the start
  const stretch = (t: number): number | undefined => {
    const v = Math.round((t / u) * 1000) / 1000;
    return Math.abs(v - 1) < 0.005 ? undefined : v;
  };
  const next: Style = {
    ...style,
    fontSize: u === 1 ? style.fontSize : fontSize,
    padding: u === 1 ? style.padding : Math.round((style.padding ?? 10) * u * 10) / 10,
    textScaleX: stretch(tx),
    textScaleY: stretch(ty),
    ...(fixedBox
      ? { width: Math.max(16, Math.round(w0 * fx)), height: Math.max(16, Math.round(h0 * fy)) }
      : {
          ...(style.width !== undefined ? { width: Math.max(16, Math.round(style.width * u)) } : {}),
          ...(style.height !== undefined ? { height: Math.max(16, Math.round(style.height * u)) } : {}),
        }),
  };
  const nextRuns = u !== 1 && runs?.some((run) => run.fontSize !== undefined)
    ? runs.map((run) => (run.fontSize === undefined ? { ...run } : { ...run, fontSize: Math.max(FREE_TRANSFORM_MIN_FONT, Math.round(run.fontSize * u * 10) / 10) }))
    : runs;
  return { style: next, runs: nextRuns };
}

/**
 * The page of a diagram document: its root, a canvas drawn as draw.io's
 * paper. Everything in the diagram is an item of it.
 */
export function isDiagramPage(sheet: Sheet, id: string): boolean {
  return sheet.structure.structureType === "diagram" && id === sheet.rootNodeId && !!sheet.nodes[id]?.style.freeform;
}

/** Nearest enclosing canvas, excluding the topic itself. */
export function freeformOwner(sheet: Sheet, id: string): string | null {
  let parentId = sheet.nodes[id]?.parentId;
  const seen = new Set<string>();
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = sheet.nodes[parentId];
    if (!parent) break;
    if (parent.style.freeform) return parent.id;
    parentId = parent.parentId;
  }
  return null;
}

/** Whether the pen writes on this map topic itself. Items of a canvas do not:
 *  there the pen writes on the canvas. */
export function canInkTopic(sheet: Sheet, id: string): boolean {
  const n = sheet.nodes[id];
  return !!n && !n.style.freeform && sheet.structure.structureType !== "diagram" && !freeformOwner(sheet, id);
}

/**
 * Nearest enclosing canvas for a relationship endpoint (either a topic id or
 * a group id). A group belongs to the canvas holding its members.
 */
export function endpointFreeformOwner(sheet: Sheet, id: string): string | null {
  if (sheet.nodes[id]) return freeformOwner(sheet, id);
  const g = sheet.boundaries.find((b) => b.id === id);
  if (!g) return null;
  for (const mid of g.memberIds) {
    const owner = freeformOwner(sheet, mid);
    if (owner) return owner;
  }
  return null;
}

/** The same default offset used by layout and containment calculations. */
export function freeformOffset(node: MindNode, index: number): { x: number; y: number } {
  return node.style.freeformPosition ?? { x: FREEFORM_PADDING + index * 24, y: FREEFORM_HEADER + FREEFORM_PADDING + index * 24 };
}

/** Local bounds of all content. Nested canvases occupy their own rectangle. */
export function freeformContentBounds(
  sheet: Sheet,
  id: string,
  size: (node: MindNode) => { w: number; h: number },
  /** Bounds of the content alone (±Infinity when empty) instead of always including the origin. */
  tight = false,
): { minX: number; minY: number; maxX: number; maxY: number } {
  const bounds = tight ? { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity } : { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  const visited = new Set<string>();
  const visit = (parentId: string, x: number, y: number): void => {
    if (visited.has(parentId)) return;
    visited.add(parentId);
    const parent = sheet.nodes[parentId];
    if (!parent) return;
    const local = parent.style.freeform || freeformOwner(sheet, parentId);
    parent.childrenIds.forEach((childId, index) => {
      const child = sheet.nodes[childId];
      if (!child) return;
      const offset = local ? freeformOffset(child, index) : { x: child.position.x - parent.position.x, y: child.position.y - parent.position.y };
      const cx = x + offset.x, cy = y + offset.y;
      const extent = size(child);
      bounds.minX = Math.min(bounds.minX, cx); bounds.minY = Math.min(bounds.minY, cy);
      bounds.maxX = Math.max(bounds.maxX, cx + extent.w); bounds.maxY = Math.max(bounds.maxY, cy + extent.h);
      if (!child.style.freeform) visit(childId, cx, cy);
    });
  };
  visit(id, 0, 0);
  // Handwriting is content too: the canvas grows to hold it and cannot shrink past it.
  const canvas = sheet.nodes[id];
  if (canvas) {
    for (const stroke of inkStrokes(canvas.style)) {
      const b = inkBounds(stroke);
      bounds.minX = Math.min(bounds.minX, b.minX); bounds.minY = Math.min(bounds.minY, b.minY);
      bounds.maxX = Math.max(bounds.maxX, b.maxX); bounds.maxY = Math.max(bounds.maxY, b.maxY);
    }
  }
  return bounds;
}
