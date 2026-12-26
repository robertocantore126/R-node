import { endpointFreeformOwner, FREEFORM_HEADER, freeformOwner, isBarePicture, isDiagramPage } from "../core/freeform";
import { isOrbit } from "../core/orbit";
import { diagramShapePath, isDiagramShape, svgPathData } from "../core/diagramShapes";
import { INK_MARK_ALPHA, inkPolyline, inkStrokes } from "../core/ink";
import { connectorRibbon } from "../layout/connectorRibbon";
import { groupBoxes, type Box } from "../layout/groups";
import { getVisualFlags } from "../render/visualFlags";
import { gridInk } from "../render/theme";
import { innerImageIds } from "../core/ops";
import { connectorBox, sideImageRects, sideOutsets, type ResolveImage } from "../layout/sideImages";
import { drawnOutsets, inkOrigin } from "../layout/inkOrigin";
/**
 * SVG export — the whole map as one vector document.
 *
 * Why vector, and why the whole thing. A 3,000-node map measures roughly
 * 4,400 × 250,000 world units: an aspect ratio of 1 to 57. Squeezing that into
 * a raster of any sane size puts 14px text at half a pixel, and a mind map is
 * not a picture anyway — it is a tree, read by navigating. SVG makes the
 * resolution question disappear: the file carries coordinates, the viewer
 * decides the zoom, and the text stays text (searchable, selectable, and a few
 * bytes instead of a few thousand pixels).
 *
 * This is a THIRD implementation of text layout after the canvas and the
 * editing overlay, which is exactly the risk the parity work was about. It is
 * mitigated by construction: the line boxes, baselines, bullets and paragraph
 * gaps all come from `wrapRunLines`, the same function the other two use. This
 * file only turns them into `<text>` elements — it decides nothing about where
 * a line breaks or how tall it is.
 *
 * Pure and framework-free, like the layout modules: sheet in, string out.
 * Everything environment-specific arrives through the options — measurement,
 * colours, image bytes — so it runs in Node under a heuristic measurer and in
 * the browser under the canvas one.
 */
import type { MindNode, Relationship, ResolvedBorder, Sheet, TextRun } from "../core/types";
import { nodeRuns, OWN_LABEL_LINE, OWN_LABEL_PAD, wrapPlainLines } from "../core/text";
import { positionedImageSlots } from "../layout/measure";
import { buildReport, publishReport, type ExportReport } from "./report";
import {
  CHART_SLOT_ALPHA,
  FONT_STACK,
  GALLERY_CAPTION_LINE_H,
  GALLERY_CAPTION_SIZE,
  LINE_HEIGHT_FACTOR,
  TEXT_INSET,
  captionLines,
  imageResolver,
  measureNode,
  wrapRunLines,
  type TextMeasurer,
} from "../layout/measure";
import { headLen, headShape, relationshipRoute, relHeads, relLabelHeight, relLabelLines, REL_LABEL_LINE, relWidth, routeEnv, type HeadShape, type RouteEnv } from "../layout/relationship";

export interface SvgExportOptions {
  measurer: TextMeasurer;
  /**
   * Fill and text colour per node, resolved by the RENDERER. Branch palettes
   * live there; recomputing them here would be a second source of truth that
   * drifts the first time a theme changes.
   */
  colorOf: (nodeId: string) => { fill: string; text: string } | null;
  /** Connector colour for a child node (its branch colour). */
  linkColorOf: (nodeId: string) => string;
  /** Outline per node, resolved by the renderer (`Renderer.nodeBorder`).
   *  Absent = boxes are filled only, as before outlines were exported. */
  borderOf?: (nodeId: string) => ResolvedBorder | null;
  /** Colour for a relationship (its own, else the theme's accent). */
  relColorOf?: (relId: string) => string;
  /** Page background. Pass null for a transparent document. */
  background: string | null;
  /**
   * `data:` URI for an image asset, or null when it cannot be read. Async
   * because the bytes live in the asset store; every image is fetched exactly
   * once even when several nodes share it.
   */
  imageDataUri?: (assetId: string) => Promise<string | null>;
  /** Margin around the drawing, in world units. */
  pad?: number;
}

interface Placed {
  node: MindNode;
  x: number;
  y: number;
  w: number;
  h: number;
}

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Trim to 3 decimals and drop the trailing zeros — a 60% smaller file on big maps. */
const n3 = (v: number): string => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? "0" : String(r);
};

/**
 * Placement, mirroring the renderer's: the position is the node's own, the
 * extent comes from the shared measurer. Collapsed subtrees are omitted — the
 * export shows what the map shows.
 */
function placeAll(sheet: Sheet, measurer: TextMeasurer): Placed[] {
  const resolveImage = imageResolver(sheet);
  const out: Placed[] = [];
  const seen = new Set<string>();
  const queue = [sheet.rootNodeId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    const node = sheet.nodes[id];
    if (!node || seen.has(id)) continue;
    seen.add(id);
    const m = measureNode(node, measurer, resolveImage);
    out.push({ node, x: node.position.x, y: node.position.y, w: m.w, h: m.h });
    if (!node.collapsed) queue.push(...node.childrenIds);
  }
  for (const node of Object.values(sheet.nodes)) {
    // A chart slot's note is only drawn while open, and an export has no
    // selection to open one.
    if (seen.has(node.id) || node.parentId || node.style.chartNote) continue;
    seen.add(node.id);
    const m = measureNode(node, measurer, resolveImage);
    out.push({ node, x: node.position.x, y: node.position.y, w: m.w, h: m.h });
  }
  return out;
}

/** The node outline, in the same geometry the canvas paints. */
/**
 * The box, filled and outlined as the renderer resolved it. A double outline
 * is two unfilled copies of the shape at the outer and inner thirds of the
 * band, exactly as the canvas strokes it.
 */
function shapeOf(p: Placed, fill: string, border: ResolvedBorder | null): string {
  const shape = p.node.style.shape ?? "rounded";
  const radius = p.node.style.cornerRadius ?? 8;
  if (!border) return shape === "none" ? "" : shapeEl(p, shape, radius, ` fill="${esc(fill)}"`);
  // An outlined text-only topic gets the default box, as on the canvas.
  const outlined = shape === "none" ? "rounded" : shape;
  const dash = border.dash.length > 0 ? ` stroke-dasharray="${border.dash.map(n3).join(" ")}"` : "";
  const cap = border.cap === "round" ? ` stroke-linecap="round"` : "";
  // A diagram shape's inner linework, stroked like the border, never filled.
  const detail = (width: number): string => {
    if (!isDiagramShape(outlined)) return "";
    const d = diagramShapePath(outlined, p.x, p.y, p.w, p.h).detail;
    return d.length ? `<path d="${svgPathData(d, n3)}" fill="none" stroke="${esc(border.color)}" stroke-width="${n3(width)}"${dash}${cap}/>` : "";
  };
  if (!border.double) {
    const f = shape === "none" ? `none` : esc(fill);
    return shapeEl(p, outlined, radius, ` fill="${f}" stroke="${esc(border.color)}" stroke-width="${n3(border.width)}"${dash}${cap}`) + detail(border.width);
  }
  const t = border.width / 3;
  const lines = [t, -t].map((d) =>
    shapeEl({ x: p.x - d, y: p.y - d, w: p.w + d * 2, h: p.h + d * 2 }, outlined, Math.max(0, radius + d), ` fill="none" stroke="${esc(border.color)}" stroke-width="${n3(t)}"${dash}${cap}`)
  );
  return (shape === "none" ? "" : shapeEl(p, shape, radius, ` fill="${esc(fill)}"`)) + lines.join("") + detail(t);
}

function shapeEl(p: { x: number; y: number; w: number; h: number }, shape: string, radius: number, f: string): string {
  const { x, y, w, h } = p;
  switch (shape) {
    case "none":
      return "";
    case "circle":
      return `<ellipse cx="${n3(x + w / 2)}" cy="${n3(y + h / 2)}" rx="${n3(w / 2)}" ry="${n3(h / 2)}"${f}/>`;
    case "diamond":
      return `<polygon points="${n3(x + w / 2)},${n3(y)} ${n3(x + w)},${n3(y + h / 2)} ${n3(x + w / 2)},${n3(y + h)} ${n3(x)},${n3(y + h / 2)}"${f}/>`;
    case "hexagon": {
      const c = Math.min(w / 4, h / 2);
      return `<polygon points="${n3(x + c)},${n3(y)} ${n3(x + w - c)},${n3(y)} ${n3(x + w)},${n3(y + h / 2)} ${n3(x + w - c)},${n3(y + h)} ${n3(x + c)},${n3(y + h)} ${n3(x)},${n3(y + h / 2)}"${f}/>`;
    }
    case "rect":
      return `<rect x="${n3(x)}" y="${n3(y)}" width="${n3(w)}" height="${n3(h)}"${f}/>`;
    default:
      if (isDiagramShape(shape)) return `<path d="${svgPathData(diagramShapePath(shape, x, y, w, h).outline, n3)}"${f}/>`;
      return `<rect x="${n3(x)}" y="${n3(y)}" width="${n3(w)}" height="${n3(h)}" rx="${n3(radius)}"${f}/>`;
  }
}

function nodeDepth(id: string, sheet: Sheet): number {
  let depth = 0;
  let cur: string | null = id;
  while (cur && cur !== sheet.rootNodeId && depth < 64) {
    cur = sheet.nodes[cur]?.parentId ?? null;
    depth++;
  }
  return cur === sheet.rootNodeId ? depth : 3;
}

/**
 * The connector, with the renderer's exact control points — a curve that
 * merely looks similar would show up as every line meeting its box at a
 * slightly wrong angle.
 */
function connector(parent: Placed, child: Placed, sheet: Sheet, color: string, taper: boolean, resolve: ResolveImage): { svg: string; sx: number; sy: number; vertical: boolean; childLeft: boolean } {
  const st = sheet.structure;
  const childLeft = child.x + child.w / 2 < parent.x + parent.w / 2;
  const vertical =
    child.y > parent.y + parent.h - 1 &&
    st.structureType !== "mindmap" &&
    !(st.structureType === "logic" && st.orientation !== "vertical");
  let sx: number, sy: number, ex: number, ey: number;
  if (vertical) {
    sx = parent.x + parent.w / 2;
    sy = parent.y + parent.h;
    ex = child.x + child.w / 2;
    ey = child.y;
  } else {
    sx = childLeft ? parent.x : parent.x + parent.w;
    sy = parent.y + parent.h / 2;
    ex = childLeft ? child.x + child.w : child.x;
    ey = child.y + child.h / 2;
  }
  // A picture hung over the connector's end: the line meets its outer edge.
  const pc = connectorBox(parent, resolve), kc = connectorBox(child, resolve);
  if (vertical) { sy += pc.bottom; ey -= kc.top; }
  else { sx += childLeft ? -pc.left : pc.right; ex += childLeft ? kc.right : -kc.left; }
  const dx = Math.abs(ex - sx);
  const cp1x = sx + (childLeft ? -dx * 0.45 : dx * 0.45);
  const cp2x = ex + (childLeft ? dx * 0.45 : -dx * 0.45);
  if (taper) {
    const depth = nodeDepth(child.node.id, sheet);
    const { forward: f, backward: b } = connectorRibbon(sx, sy, cp1x, sy, cp2x, ey, ex, ey, depth, vertical);
    const d = `M${n3(f.x0)},${n3(f.y0)}C${n3(f.cp1x)},${n3(f.cp1y)} ${n3(f.cp2x)},${n3(f.cp2y)} ${n3(f.x1)},${n3(f.y1)}L${n3(b.x0)},${n3(b.y0)}C${n3(b.cp1x)},${n3(b.cp1y)} ${n3(b.cp2x)},${n3(b.cp2y)} ${n3(b.x1)},${n3(b.y1)}Z`;
    return { svg: `<path d="${d}" fill="${esc(color)}"/>`, sx, sy, vertical, childLeft };
  }
  return {
    svg: `<path d="M${n3(sx)},${n3(sy)}C${n3(cp1x)},${n3(sy)} ${n3(cp2x)},${n3(ey)} ${n3(ex)},${n3(ey)}" fill="none" stroke="${esc(color)}" stroke-width="1.7"/>`,
    sx,
    sy,
    vertical,
    childLeft,
  };
}

/** One head — the shape the canvas paints (layout/relationship.ts, I9). */
function arrowHead(shape: HeadShape | null, color: string, width: number): string {
  if (!shape) return "";
  if (shape.kind === "circle") return `<circle cx="${n3(shape.c.x)}" cy="${n3(shape.c.y)}" r="${n3(shape.r)}" fill="${esc(color)}"/>`;
  const pts = shape.pts.map((p) => `${n3(p.x)},${n3(p.y)}`).join(" ");
  return shape.fill
    ? `<polygon points="${pts}" fill="${esc(color)}"/>`
    : `<polyline points="${pts}" fill="none" stroke="${esc(color)}" stroke-width="${n3(width)}" stroke-linecap="round" stroke-linejoin="round"/>`;
}

/**
 * A relationship, mirroring the renderer's drawRelationship: the same route
 * (layout/relationship.ts — curve cut at the borders, straight, elbow, or
 * pinned to anchors) and the same heads, tip on the border and angled along
 * the line's real direction there.
 */
function relationship(rel: Relationship, byId: Map<string, Box>, color: string, env: RouteEnv = {}): string {
  const a = byId.get(rel.fromId);
  const b = byId.get(rel.toId);
  if (!a || !b) return "";
  const route = relationshipRoute(rel, a, b, env.obstacles, env.origin);
  const width = relWidth(rel);
  const dash =
    rel.lineStyle === "dashed" ? ` stroke-dasharray="7 5"` : rel.lineStyle === "dotted" ? ` stroke-dasharray="2 4"` : "";
  let d: string;
  if (route.path.kind === "curve") {
    const c = route.path.b;
    d = `M${n3(c.p0.x)},${n3(c.p0.y)}C${n3(c.p1.x)},${n3(c.p1.y)} ${n3(c.p2.x)},${n3(c.p2.y)} ${n3(c.p3.x)},${n3(c.p3.y)}`;
  } else {
    d = route.path.pts.map((p, i) => `${i ? "L" : "M"}${n3(p.x)},${n3(p.y)}`).join("");
  }
  const parts = [`<path d="${d}" fill="none" stroke="${esc(color)}" stroke-width="${n3(width)}" stroke-linejoin="round"${dash}/>`];
  const heads = relHeads(rel);
  const len = headLen(width);
  parts.push(arrowHead(headShape(heads.end, route.end.from, route.end.tip, len), color, width));
  parts.push(arrowHead(headShape(heads.start, route.start.from, route.start.tip, len), color, width));
  if (rel.label) {
    const mx = route.mid.x, my = route.mid.y;
    // Width is estimated (the canvas measures it); close enough for a chip.
    const lines = relLabelLines(rel.label);
    const w = Math.max(...lines.map((l) => l.length)) * 7 + 10;
    const h = relLabelHeight(lines.length);
    parts.push(`<rect x="${n3(mx - w / 2)}" y="${n3(my - h / 2)}" width="${n3(w)}" height="${n3(h)}" fill="#ffffff"/>`);
    lines.forEach((l, i) => parts.push(
      `<text x="${n3(mx)}" y="${n3(my + 0.5 + (i - (lines.length - 1) / 2) * REL_LABEL_LINE)}" text-anchor="middle" dominant-baseline="middle" font-size="12" font-weight="600" fill="${esc(color)}">${esc(l)}</text>`
    ));
  }
  return parts.join("");
}

/**
 * The title, as one `<text>` per segment placed on its own baseline.
 *
 * This loop is a transcription of the renderer's: same maxW, same gap-then-
 * baseline order, same left-vs-centre rule, same rule that a list item is
 * always left aligned. Deviating anywhere here reintroduces exactly the
 * divergence the parity harness was built to close.
 */
/** A label painted at the top or bottom of its box (Style.titleAt), as the canvas paints it. */
function ownLabel(p: Placed, color: string, measurer: TextMeasurer): string {
  const n = p.node;
  if (!n.title.trim()) return "";
  const size = n.style.fontSize ?? 14;
  const font = { fontSize: size, fontWeight: n.style.fontWeight ?? 400, italic: !!n.style.italic };
  const lines = wrapPlainLines(n.title, Math.max(20, p.w - OWN_LABEL_PAD * 2), (t) => measurer.measure(t, font).width);
  const lh = size * OWN_LABEL_LINE;
  const top = n.style.titleAt === "bottom" ? p.y + p.h - OWN_LABEL_PAD - lines.length * lh : p.y + OWN_LABEL_PAD;
  const left = n.style.align === "left";
  const x = left ? p.x + OWN_LABEL_PAD : p.x + p.w / 2;
  const attrs = `font-size="${n3(size)}" font-weight="${font.fontWeight}"${font.italic ? ` font-style="italic"` : ""} fill="${esc(color)}" text-anchor="${left ? "start" : "middle"}" dominant-baseline="hanging"`;
  return lines.map((l, i) => `<text x="${n3(x)}" y="${n3(top + i * lh)}" ${attrs}>${esc(l)}</text>`).join("");
}

function title(
  p: Placed,
  color: string,
  pos: ReturnType<typeof positionedImageSlots>,
  measurer: TextMeasurer,
): string {
  const n = p.node;
  const size = n.style.fontSize ?? 14;
  const pad = n.style.padding ?? 10;
  // Same wrap width as the canvas drawText: side images shrink it.
  const maxW = Math.max(20, p.w - pad * 2 - TEXT_INSET - pos.sidePadW);
  const lines = wrapRunLines(nodeRuns(n.title, n.titleRuns), maxW, measurer, n.style);
  if (lines.length === 0) return "";

  let totalH = 0;
  for (const line of lines) totalH += (line.height ?? size * LINE_HEIGHT_FACTOR) + (line.gapPx ?? 0);

  // Same placement as the canvas drawText: the middle column, between the
  // top/bottom images and the side ones.
  //
  // Read from the INSETS, not by re-deriving the blocks from the slots. The
  // two agreed exactly while images were the only thing that reserved space,
  // which is why the duplicate survived; a gallery grid also reserves from the
  // bottom, and only the insets know that. The canvas drawText already reads
  // them for the same reason.
  const topBlock = pos.insets.top;
  const botBlock = pos.insets.bottom;
  const midH = topBlock + totalH + botBlock;
  const startY = p.y + pad + topBlock + Math.max(0, (p.h - pad * 2 - midH) / 2);
  const startX = p.x + pad + pos.insets.left;

  const baseWeight = n.style.fontWeight ?? 400;
  const nodeItalic = n.style.italic ?? false;
  const strike = n.style.strikethrough ?? false;
  const nodeUnderline = n.style.underline ?? false;

  const attrs = (run: TextRun): { size: number; weight: number; italic: boolean } => {
    const bold = (run.bold ?? false) || baseWeight >= 700;
    return {
      size: run.fontSize ?? size,
      weight: bold ? 700 : baseWeight,
      italic: (run.italic ?? false) || nodeItalic,
    };
  };
  /** The style attributes that decide whether two runs can share a tspan. */
  const styleKey = (run: TextRun): string => {
    const a = attrs(run);
    return `${a.size}|${a.weight}|${a.italic ? 1 : 0}|${run.color ?? color}|${(run.underline ?? false) || nodeUnderline ? 1 : 0}`;
  };
  const spanAttrs = (run: TextRun): string => {
    const a = attrs(run);
    const deco = [(run.underline ?? false) || nodeUnderline ? "underline" : "", strike ? "line-through" : ""]
      .filter(Boolean)
      .join(" ");
    return (
      ` font-size="${n3(a.size)}"` +
      (a.weight !== 400 ? ` font-weight="${a.weight}"` : "") +
      (a.italic ? ` font-style="italic"` : "") +
      ` fill="${esc(run.color ?? color)}"` +
      (deco ? ` text-decoration="${deco}"` : "")
    );
  };

  /**
   * One `<text>` per line, with a `<tspan>` per style change — NOT one element
   * per token with an x we computed.
   *
   * `wrapRunLines` returns a segment per token (spaces included), so the
   * per-token version had to place each word at a measured advance. That
   * bakes OUR font metrics into the file, and the file is rendered by someone
   * else's font engine: any disagreement shows up as widening gaps between
   * words, accumulating along the line. Letting the SVG renderer space a line
   * it is drawing anyway removes the whole class of error — our only claim is
   * where the line STARTS.
   *
   * xml:space="preserve" is required: the spaces are their own segments, and
   * SVG collapses whitespace without it.
   */
  const lineText = (segs: { text: string; run: TextRun }[], x: number, y: number): string => {
    if (segs.length === 0) return "";
    const parts: string[] = [];
    let i = 0;
    while (i < segs.length) {
      const key = styleKey(segs[i].run);
      let text = "";
      const run = segs[i].run;
      while (i < segs.length && styleKey(segs[i].run) === key) text += segs[i++].text;
      if (text) parts.push(`<tspan${spanAttrs(run)}>${esc(text)}</tspan>`);
    }
    return `<text x="${n3(x)}" y="${n3(y)}" xml:space="preserve">${parts.join("")}</text>`;
  };

  const out: string[] = [];
  let yCursor = startY;
  for (const line of lines) {
    const lh = line.height ?? size * LINE_HEIGHT_FACTOR;
    yCursor += line.gapPx ?? 0;
    const baselineY = yCursor + (line.baseline ?? lh * 0.8);
    const indent = line.indent ?? 0;
    if (line.bullet) {
      out.push(lineText([{ text: line.bullet.char, run: line.bullet.run }], startX + line.bullet.x, baselineY));
    }
    const isList = indent > 0 || !!line.bullet;
    const x = startX + (n.style.align === "left" || isList ? indent : (maxW - line.width) / 2);
    // Trailing whitespace is excluded from line.width (as CSS does when
    // centering), so emitting it would push a centred line off by that much.
    const segs = [...line.segments];
    while (segs.length > 0 && segs[segs.length - 1].text.trim() === "") segs.pop();
    out.push(lineText(segs, x, baselineY));
    yCursor += lh;
  }
  return out.join("");
}

export interface SvgExportResult {
  svg: string;
  nodes: number;
  images: number;
  /** Images referenced but not readable — reported, never silently dropped. */
  imagesMissing: number;
  width: number;
  height: number;
  /** Self-audit: coverage, declared gaps, threshold warnings. */
  report: ExportReport;
  /** Total size, and how much of it is embedded image data. Reported because
   *  on a picture-heavy map the images ARE the file: an export measured at
   *  110MB turned out to be 103MB of base64. */
  bytes: number;
  imageBytes: number;
}

/**
 * Read the document back.
 *
 * A file that does not parse renders as nothing, and "nothing" is
 * indistinguishable from "empty map" until a person opens it — which is how a
 * blank PDF reached the user tonight while every structural check passed.
 * Also asserts the drawing is inside the viewBox: geometry outside it is
 * invisible without being malformed.
 */
function selfCheckSvg(svg: string, minX: number, minY: number, w: number, h: number): { ok: boolean; detail: string } {
  if (typeof DOMParser === "undefined") return { ok: true, detail: "not attempted (no DOMParser)" };
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const err = doc.querySelector("parsererror");
  if (err) return { ok: false, detail: `XML does not parse: ${err.textContent?.slice(0, 160) ?? "?"}` };
  let outside = 0;
  for (const r of Array.from(doc.querySelectorAll("rect, image"))) {
    const x = Number(r.getAttribute("x") ?? 0);
    const y = Number(r.getAttribute("y") ?? 0);
    if (x < minX - 1 || y < minY - 1 || x > minX + w + 1 || y > minY + h + 1) outside++;
  }
  return outside === 0
    ? { ok: true, detail: "parses; all geometry inside the viewBox" }
    : { ok: false, detail: `${outside} shapes outside the viewBox — invisible when opened` };
}

export async function sheetToSvg(sheet: Sheet, opts: SvgExportOptions): Promise<SvgExportResult> {
  const t0 = performance.now();
  const pad = opts.pad ?? 40;
  const placed = placeAll(sheet, opts.measurer);
  // Elbow arrows go around the same boxes as on screen.
  const obstaclesOf = (rel: Relationship): RouteEnv => routeEnv(sheet, placed, rel);
  if (placed.length === 0) {
    const empty = `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`;
    const report = buildReport({ format: "svg", sheet, ms: 0, bytes: empty.length, emitted: {}, honoured: [], units: {} });
    return { svg: empty, nodes: 0, images: 0, imagesMissing: 0, width: 1, height: 1, bytes: empty.length, imageBytes: 0, report };
  }

  const resolveImage = imageResolver(sheet);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of placed) {
    const o = drawnOutsets(p, p.node, resolveImage, sideOutsets(p, p.node, resolveImage)) ?? { left: 0, right: 0, top: 0, bottom: 0 };
    if (p.x - o.left < minX) minX = p.x - o.left;
    if (p.y - o.top < minY) minY = p.y - o.top;
    if (p.x + p.w + o.right > maxX) maxX = p.x + p.w + o.right;
    if (p.y + p.h + o.bottom > maxY) maxY = p.y + p.h + o.bottom;
  }
  minX -= pad; minY -= pad; maxX += pad; maxY += pad;
  const width = maxX - minX;
  const height = maxY - minY;

  // Every distinct asset is fetched once, however many nodes point at it.
  const uris = new Map<string, string | null>();
  let imageBytes = 0;
  if (opts.imageDataUri) {
    const ids = new Set<string>();
    for (const p of placed) {
      const pos = positionedImageSlots(p, p.node, resolveImage);
      for (const it of pos.items) ids.add(it.id);
      // Gallery and chart cells too — without them every cell exported as a
      // "missing" placeholder. An empty chart slot has no asset to fetch.
      for (const c of pos.cells) if (c.id) ids.add(c.id);
      for (const r of sideImageRects(p, p.node, resolveImage)) ids.add(r.item.id);
    }
    for (const id of ids) {
      const uri = await opts.imageDataUri(id);
      uris.set(id, uri);
      if (uri) imageBytes += uri.length;
    }
  }

  const byId = new Map(placed.map((p) => [p.node.id, p]));
  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
      `width="${n3(width)}" height="${n3(height)}" viewBox="${n3(minX)} ${n3(minY)} ${n3(width)} ${n3(height)}" ` +
      `font-family="${esc(FONT_STACK)}" text-rendering="optimizeLegibility">`
  );
  if (opts.background) {
    parts.push(`<rect x="${n3(minX)}" y="${n3(minY)}" width="${n3(width)}" height="${n3(height)}" fill="${esc(opts.background)}"/>`);
  }

  let freeformDotIdx = 0;

  for (const p of placed) {
    if (!p.node.style.freeform) continue;
    // A diagram's page is the paper, not a canvas box: no frame, no "Freeform".
    if (isDiagramPage(sheet, p.node.id)) continue;
    const box = p.node.style.container;
    if (box) {
      // A diagram container, as on screen: header band, centred title, no grid.
      const rx = p.node.style.shape === "rect" ? 0 : 8;
      const stroke = esc(p.node.style.stroke ?? "#94a3b8");
      const dash = p.node.style.borderStyle === "dashed" ? ` stroke-dasharray="6 4"` : "";
      parts.push(`<rect x="${n3(p.x)}" y="${n3(p.y)}" width="${n3(p.w)}" height="${n3(p.h)}" rx="${rx}" fill="${esc(p.node.style.fill ?? "none")}"/>`);
      if (box.headerFill) {
        parts.push(`<rect x="${n3(p.x)}" y="${n3(p.y)}" width="${n3(p.w)}" height="${FREEFORM_HEADER}" fill="${esc(box.headerFill)}"/>`);
        parts.push(`<line x1="${n3(p.x)}" y1="${n3(p.y + FREEFORM_HEADER)}" x2="${n3(p.x + p.w)}" y2="${n3(p.y + FREEFORM_HEADER)}" stroke="${stroke}"/>`);
      }
      parts.push(`<rect x="${n3(p.x)}" y="${n3(p.y)}" width="${n3(p.w)}" height="${n3(p.h)}" rx="${rx}" fill="none" stroke="${stroke}" stroke-width="${n3(p.node.style.borderWidth ?? 1)}"${dash}/>`);
      const left = p.node.style.align === "left";
      parts.push(`<text x="${n3(left ? p.x + 10 : p.x + p.w / 2)}" y="${n3(p.y + FREEFORM_HEADER / 2)}" text-anchor="${left ? "start" : "middle"}" dominant-baseline="middle" font-size="${p.node.style.fontSize ?? 13}" font-weight="600" fill="${esc(p.node.style.textColor ?? "#1a1a1a")}">${esc(p.node.title)}</text>`);
      continue;
    }
    const fill = p.node.style.fill ?? "#ffffff";
    const stroke = p.node.style.stroke ?? "#94a3b8";
    const pid = `ff-dots-${++freeformDotIdx}`;
    parts.push(`<rect x="${n3(p.x)}" y="${n3(p.y)}" width="${n3(p.w)}" height="${n3(p.h)}" rx="12" fill="${esc(fill)}" stroke="${esc(stroke)}"/>`);
    parts.push(`<defs><pattern id="${pid}" patternUnits="userSpaceOnUse" x="${n3(p.x)}" y="${n3(p.y)}" width="20" height="20"><circle cx="10" cy="10" r="1.5" fill="${esc(gridInk(fill, 0.22))}"/></pattern></defs>`);
    parts.push(`<rect x="${n3(p.x)}" y="${n3(p.y)}" width="${n3(p.w)}" height="${n3(p.h)}" rx="12" fill="url(#${pid})"/>`);
    parts.push(`<rect x="${n3(p.x)}" y="${n3(p.y)}" width="${n3(p.w)}" height="${n3(p.h)}" rx="12" fill="none" stroke="${esc(stroke)}"/>`);
  }
  // Connectors first, then relationships, so every box paints over the line
  // that reaches it — the arrowheads sit at the borders and stay visible.
  const vflags = getVisualFlags();
  parts.push("<g>");
  const seenJunctions = vflags.junctions ? new Set<string>() : null;
  const junctionDots: string[] = [];
  for (const p of placed) {
    if (!p.node.parentId) continue;
    const parent = byId.get(p.node.parentId);
    // A gravitating topic sits on its parent: no connector (core/orbit.ts).
    if (parent && !parent.node.style.freeform && !(p.node.style.orbit && isOrbit(sheet, p.node))) {
      const color = opts.linkColorOf(p.node.id);
      const res = connector(parent, p, sheet, color, vflags.taper, resolveImage);
      parts.push(res.svg);
      if (seenJunctions && nodeDepth(p.node.id, sheet) >= 2) {
        const side = res.vertical ? "v" : res.childLeft ? "l" : "r";
        const jKey = `${parent.node.id}|${side}`;
        if (!seenJunctions.has(jKey)) {
          seenJunctions.add(jKey);
          junctionDots.push(`<circle cx="${n3(res.sx)}" cy="${n3(res.sy)}" r="3" fill="${esc(color)}"/>`);
        }
      }
    }
  }
  for (const dot of junctionDots) parts.push(dot);
  parts.push("</g>");

  const relEndById = new Map<string, Box>(byId);
  if (sheet.boundaries.length > 0) {
    for (const [gid, gb] of groupBoxes(sheet, byId)) relEndById.set(gid, gb.box);
  }
  let relationships = 0;
  // Diagram arrows (both ends inside a canvas) are painted over the boxes, as on screen.
  const inCanvas = (rel: Relationship): boolean => !!endpointFreeformOwner(sheet, rel.fromId) && !!endpointFreeformOwner(sheet, rel.toId);
  const overRels: string[] = [];
  if (sheet.relationships.length > 0) {
    parts.push("<g>");
    for (const rel of sheet.relationships) {
      if (inCanvas(rel)) {
        const el = relationship(rel, relEndById, opts.relColorOf ? opts.relColorOf(rel.id) : "#4f46e5", obstaclesOf(rel));
        if (el) { overRels.push(el); relationships++; }
        continue;
      }
      const color = opts.relColorOf ? opts.relColorOf(rel.id) : "#4f46e5";
      const el = relationship(rel, relEndById, color, obstaclesOf(rel));
      if (el) {
        parts.push(el);
        relationships++;
      }
    }
    parts.push("</g>");
  }

  let images = 0;
  let imagesMissing = 0;
  for (const p of placed) {
    const n = p.node;
    if (n.style.freeform) continue;
    const colors = opts.colorOf(n.id);
    const fill = colors?.fill ?? "#ffffff";
    const text = colors?.text ?? "#1a1a1a";
    // The item's own opacity, over box, pictures and text alike, as on screen.
    const alpha = n.style.opacity ?? 1;
    const turn = n.style.rotation ? ` transform="rotate(${n3(n.style.rotation)} ${n3(p.x + p.w / 2)} ${n3(p.y + p.h / 2)})"` : "";
    parts.push(alpha < 1 ? `<g opacity="${n3(alpha)}"${turn}>` : `<g${turn}>`);
    const shape = isBarePicture(n) ? null : shapeOf(p, fill, opts.borderOf ? opts.borderOf(n.id) : null); // a bare picture has no box
    if (shape) parts.push(shape);
    const boxShape = n.style.shape ?? "rounded";
    // The canvas's accent strip: an inset pill inside the padding, never on
    // pictures or galleries; the text keeps its original place.
    if (vflags.accentStrip && !n.style.code && !isBarePicture(n) && !n.style.gallery && innerImageIds(n).length === 0 && !n.style.fill && !freeformOwner(sheet, n.id) && (boxShape === "rounded" || boxShape === "rect") && nodeDepth(n.id, sheet) >= 2) {
      const parent = n.parentId ? byId.get(n.parentId) : undefined;
      const onRight = parent ? p.x + p.w / 2 >= parent.x + parent.w / 2 : p.x + p.w / 2 >= 0;
      const inset = 2, barW = 3, vPad = Math.min(6, p.h * 0.25);
      const sx = onRight ? p.x + inset : p.x + p.w - inset - barW;
      parts.push(`<rect x="${n3(sx)}" y="${n3(p.y + vPad)}" width="${barW}" height="${n3(p.h - vPad * 2)}" rx="${n3(barW / 2)}" fill="${esc(opts.linkColorOf(n.id))}"/>`);
    }

    const pos = positionedImageSlots(p, n, resolveImage);
    const border = sideImageRects(p, n, resolveImage).map((r) => ({ id: r.item.id, x: r.x, y: r.y, size: { w: r.w, h: r.h } }));
    for (const it of [...pos.items, ...border]) {
      const uri = uris.get(it.id) ?? null;
      if (uri) {
        parts.push(`<image x="${n3(it.x)}" y="${n3(it.y)}" width="${n3(it.size.w)}" height="${n3(it.size.h)}" href="${uri}" preserveAspectRatio="none"/>`);
        images++;
      } else {
        // The box still occupies its space: dropping it would reflow nothing
        // (the layout already accounted for it) but would leave a silent hole.
        parts.push(`<rect x="${n3(it.x)}" y="${n3(it.y)}" width="${n3(it.size.w)}" height="${n3(it.size.h)}" fill="none" stroke="${esc(text)}" stroke-opacity="0.25" stroke-dasharray="4 3"/>`);
        imagesMissing++;
      }
    }
    // Gallery cells (T25). "slice" is SVG's own cover: the picture scales to
    // fill the cell and the overflow is clipped to the <image> viewport, which
    // is exactly the centred square crop the canvas computes — expressed once,
    // by the renderer that has it built in, instead of arithmetic that could
    // drift from the canvas's.
    for (const c of pos.cells) {
      const uri = c.id ? uris.get(c.id) ?? null : null;
      if (pos.gallery?.chart) {
        // Chart slot: the frame always, the picture whole inside it (`pic`
        // is already the letterboxed rect, so "none" is exact).
        parts.push(
          `<rect x="${n3(c.x)}" y="${n3(c.y)}" width="${n3(c.w)}" height="${n3(c.h)}" fill="${esc(text)}" fill-opacity="${CHART_SLOT_ALPHA}"/>`
        );
        if (uri) {
          parts.push(
            `<image x="${n3(c.pic.x)}" y="${n3(c.pic.y)}" width="${n3(c.pic.w)}" height="${n3(c.pic.h)}" href="${uri}" preserveAspectRatio="none"/>`
          );
          images++;
        } else if (c.id) imagesMissing++;
      } else if (uri) {
        parts.push(
          `<image x="${n3(c.x)}" y="${n3(c.y)}" width="${n3(c.w + (c.bleed?.r ?? 0))}" height="${n3(c.h + (c.bleed?.b ?? 0))}" href="${uri}" preserveAspectRatio="xMidYMid slice"/>`
        );
        images++;
      } else {
        parts.push(
          `<rect x="${n3(c.x)}" y="${n3(c.y)}" width="${n3(c.w)}" height="${n3(c.h)}" fill="none" stroke="${esc(text)}" stroke-opacity="0.25" stroke-dasharray="4 3"/>`
        );
        imagesMissing++;
      }
      if (c.caption && c.captionH > 0) {
        // Centred under the cell, on the caption band's own baselines. The
        // wrap is NOT decided here: `captionLines` is the one function the
        // canvas, this export and the PDF all ask, so one document cannot
        // break a file name in three places. One <text> per line rather than
        // tspans — the lines are independent, centred, and a tspan dy would
        // re-derive the pitch the shared constant already owns.
        const lines = captionLines(c.caption, c.w, (s) =>
          opts.measurer.measure(s, { fontSize: GALLERY_CAPTION_SIZE, fontFamily: FONT_STACK }).width
        );
        for (let i = 0; i < lines.length; i++) {
          const y = c.captionY + GALLERY_CAPTION_SIZE + i * GALLERY_CAPTION_LINE_H;
          parts.push(
            `<text x="${n3(c.x + c.w / 2)}" y="${n3(y)}" font-family="${esc(FONT_STACK)}" font-size="${n3(GALLERY_CAPTION_SIZE)}" fill="${esc(text)}" fill-opacity="0.7" text-anchor="middle">${esc(lines[i])}</text>`
          );
        }
      }
    }
    // Stretched text (Style.textScaleX/Y): laid out in the unstretched box and
    // scaled about the centre, exactly as Renderer.drawNode paints it.
    const sx = n.style.textScaleX ?? 1, sy = n.style.textScaleY ?? 1;
    if (sx !== 1 || sy !== 1) {
      const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
      const up = { ...p, x: cx - p.w / sx / 2, y: cy - p.h / sy / 2, w: p.w / sx, h: p.h / sy };
      parts.push(`<g transform="translate(${n3(cx)} ${n3(cy)}) scale(${n3(sx)} ${n3(sy)}) translate(${n3(-cx)} ${n3(-cy)})">`);
      parts.push(n.style.titleAt ? ownLabel(up, text, opts.measurer) : title(up, text, positionedImageSlots(up, n, resolveImage), opts.measurer));
      parts.push(`</g>`);
    } else parts.push(n.style.titleAt ? ownLabel(p, text, opts.measurer) : title(p, text, pos, opts.measurer));
    parts.push(`</g>`);
  }
  if (overRels.length) parts.push("<g>", ...overRels, "</g>");
  // Handwriting last, over the items on its canvas, as on screen.
  for (const p of placed) {
    if (!p.node.style.ink) continue;
    const at = inkOrigin(p, p.node, resolveImage);
    for (const stroke of inkStrokes(p.node.style)) {
      const line = inkPolyline(stroke);
      let d = "";
      for (let i = 0; i < line.length; i += 2) d += `${i === 0 ? "M" : "L"}${n3(at.x + line[i])} ${n3(at.y + line[i + 1])}`;
      parts.push(`<path d="${d}" fill="none" stroke="${esc(stroke.color ?? "#1a1a1a")}" stroke-width="${n3(stroke.width)}" stroke-linecap="round" stroke-linejoin="round"${stroke.mark ? ` stroke-opacity="${INK_MARK_ALPHA}"` : ""}/>`);
    }
  }
  parts.push("</svg>");

  const svg = parts.join("");
  const elements = (svg.match(/<(text|tspan|path|rect|ellipse|polygon|image|g)[ />]/g) ?? []).length;
  const report = buildReport({
    format: "svg",
    sheet,
    ms: performance.now() - t0,
    bytes: svg.length,
    emitted: { nodes: placed.length, images, relationships, boundaries: 0, summaries: 0 },
    // Declared, not detected: an exporter cannot notice what it never thought
    // of, so it lists what it covers and the gap is computed against the
    // document. Everything absent here is a known omission.
    honoured: ["fill", "textColor", "fontSize", "fontWeight", "italic", "underline", "shape", "textScaleX", "textScaleY", "cornerRadius", "image", "imageWidth", "align", "width", "height", ...(opts.borderOf ? (["stroke", "borderWidth", "borderStyle"] as const) : [])],
    units: { elements, imageBytes },
    // The document is parsed back: an SVG that does not parse renders as
    // nothing, which is exactly how the PDF failure stayed invisible.
    selfCheck: selfCheckSvg(svg, minX, minY, width, height),
  });
  void publishReport(report);
  return { svg, nodes: placed.length, images, imagesMissing, width, height, bytes: svg.length, imageBytes, report };
}
