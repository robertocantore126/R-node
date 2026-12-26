import { phoneMapPages } from "./pdfPhone";
import { endpointFreeformOwner, FREEFORM_HEADER, isBarePicture, isDiagramPage } from "../core/freeform";
import { isOrbit } from "../core/orbit";
import { diagramShapePath, isDiagramShape, pdfPathOps } from "../core/diagramShapes";
import { INK_MARK_ALPHA, inkPolyline, inkStrokes } from "../core/ink";
import { connectorBox, sideImageRects, sideOutsets, type ResolveImage } from "../layout/sideImages";
import { drawnOutsets, inkOrigin } from "../layout/inkOrigin";
import { borderDash, DEFAULT_GROUP_BORDER_WIDTH, GROUP_FILL_ALPHA, groupDash, groupLabel, type Group, type ResolvedBorder } from "../core/types";
import { THEMES, paperColor, readableOn, type RenderTheme } from "../render/theme";
import { groupBoxes, groupRadius, wavePoints, type Box } from "../layout/groups";
import { GROUP_LABEL_FONT, GROUP_LABEL_H, GROUP_LABEL_INSET } from "../layout/measure";
import { connectorRibbon } from "../layout/connectorRibbon";
import { getVisualFlags } from "../render/visualFlags";
/**
 * PDF export — one tall strip of paper, cut into pages.
 *
 * THE RULE: the map is never split horizontally, only vertically. The whole
 * width lands on every sheet at ONE scale, and the sheets are contiguous bands
 * of the canvas stacked top to bottom, so stacking the printout reconstructs
 * the map exactly. This is what draw.io does, and it is the only arrangement in
 * which a reader keeps their bearings: a mind map is read along its branches,
 * and a branch that leaves the right-hand edge and resumes three sheets later
 * has been cut across the grain.
 *
 * Three properties follow, and each one was a bug in the version before this:
 *
 *   - ELEMENTS KEEP THEIR CANVAS POSITION. There is a single world-to-paper
 *     transform for the whole document; a page differs from its neighbour only
 *     by which horizontal band of the world it shows. Nothing is re-anchored,
 *     re-centred, or nudged per page. The previous version bucketed topics by
 *     which cell held their CENTRE and gave each page its own origin plus a
 *     bleed margin, which moved topics relative to each other across a cut.
 *
 *   - THE CUT IS SEAMLESS. A topic straddling a boundary is drawn on BOTH
 *     sheets, each showing its half, because membership is decided by whether a
 *     box INTERSECTS the band — not by where its centre falls. Assigning by
 *     centre drew it once and clipped the overhang away, leaving a gap on the
 *     neighbour.
 *
 *   - THE SCALE IS DERIVED FROM THE WIDTH, ONCE. It is the factor that makes
 *     the map's full width fit the usable page width, capped at true size so a
 *     narrow map is not blown up to fill the paper. So the PAGE SIZE is the
 *     readability control: a wider sheet means a bigger scale means larger
 *     text. A4 is genuinely too small for most maps — hence the default here,
 *     and the presets.
 *
 * Nothing stalls, at any map size, because each page carries its own content
 * stream and a viewer drawing page 7 never parses the other fifty-nine. That is
 * the problem the SVG export cannot solve at any file size — 95,000 DOM nodes
 * stall whether they weigh 110MB or 10MB. It is also why the drawing is NOT
 * authored once as a Form XObject placed per page under a clip, which is the
 * tempting trick: a clipped form still makes the viewer execute every operator
 * and discard most of them, so the whole cost would come back once per page.
 *
 * KNOWN GAPS, declared here and in the report rather than discovered later.
 * The fonts are the four Helvetica faces of the base-14 set, so nothing is
 * embedded: run-level bold, italic, colour, per-run size, underline, strike
 * and list bullets are all reproduced, and only the GLYPHS are the viewer's.
 * The LAYOUT is ours too: the file declares its own
 * /Widths, measured with R-node's measurer, so the viewer advances exactly as
 * the canvas advances instead of by Helvetica's metrics. What remains is that
 * Helvetica glyphs are drawn at Segoe UI advances, which leaves a letter
 * marginally loose or tight inside a word — invisible at 0.048 scale, visible
 * at 1:1, and the reason embedding a font is the next piece of work rather
 * than a nicety. Text outside WinAnsi is transliterated where an accent can be
 * stripped and "?" otherwise, counted as `unmappableChars`.
 *
 * Pictures go in whatever their format: JPEG bytes pass through untouched,
 * everything else is decoded to RGB by the caller and deflated here, with
 * transparency carried as an /SMask. Freeform canvases, grids, standard topic
 * shapes and group boundaries are vector paths. Code topics, custom artwork
 * and summaries still have the limitations declared in the export report.
 */
// zlibSync, NOT deflateSync: /FlateDecode means zlib (RFC 1950), and fflate's
// deflateSync emits RAW deflate with no header. A viewer cannot decode that, so
// it renders nothing — a blank page from a file whose structure, xref and
// offsets are all perfectly valid. That is how a blank PDF once passed every
// check we had.
import { unzlibSync, zlibSync } from "fflate";
import { buildReport, publishReport, type ExportReport } from "./report";
import type { MindNode, Relationship, Sheet, TextRun } from "../core/types";
import { nodeRuns, OWN_LABEL_LINE, OWN_LABEL_PAD, wrapPlainLines } from "../core/text";
import { headLen, headShape, relationshipRoute, relHeads, relLabelHeight, relLabelLines, REL_LABEL_LINE, relWidth, routeEnv, routeYRange, type HeadShape, type RelRoute, type RouteEnv } from "../layout/relationship";
import {
  FONT_STACK,
  GALLERY_CAPTION_LINE_H,
  GALLERY_CAPTION_SIZE,
  CHART_SLOT_ALPHA,
  LINE_HEIGHT_FACTOR,
  TEXT_INSET,
  captionLines,
  imageResolver,
  measureNode,
  positionedImageSlots,
  wrapRunLines,
  type Bezier3,
  type TextMeasurer,
} from "../layout/measure";

/**
 * ISO page sizes in points, landscape (wide side first).
 *
 * The page size is the readability control, because the scale is whatever makes
 * the map's width fit it. A4 is on the list for completeness; it is too narrow
 * for anything but a small map, which is why the default is A1 — a map 3,100
 * units wide still prints at true size on it, and copy shops plot A1.
 */
export const PAGE_SIZES = {
  A4: { w: 841.89, h: 595.28 },
  A3: { w: 1190.55, h: 841.89 },
  A2: { w: 1683.78, h: 1190.55 },
  A1: { w: 2383.94, h: 1683.78 },
  A0: { w: 3370.39, h: 2383.94 },
} as const;

export type PageSizeName = keyof typeof PAGE_SIZES;

/** 1cm. */
const DEFAULT_MARGIN = 28.35;
/**
 * True size: world units are CSS pixels (96dpi), PDF units are points (72dpi),
 * so 0.75 pt/unit prints at the same physical size as the screen at 100%.
 *
 * This is a CEILING now, not the scale. The scale fits the map's width to the
 * page and is capped here, so a map narrower than the sheet is drawn at true
 * size with white space either side rather than blown up to fill it.
 */
export const PT_PER_UNIT = 0.75;

/**
 * The four Helvetica faces of the base-14 set, so a bold or italic run is
 * drawn bold or italic instead of being flattened.
 *
 * All four are guaranteed present in every viewer, so this buys run-level
 * weight and slant for nothing — no embedding, no bytes. It does not buy
 * their metrics, and it must not: a style change mid-line is a place where the
 * exporter has to state where the second face starts, and Helvetica's widths
 * are not the widths that decided the line. See `widthTable` for what the file
 * declares instead.
 */
const BASE_FONTS = [
  { name: "F1", base: "Helvetica", bold: false, italic: false },
  { name: "F2", base: "Helvetica-Bold", bold: true, italic: false },
  { name: "F3", base: "Helvetica-Oblique", bold: false, italic: true },
  { name: "F4", base: "Helvetica-BoldOblique", bold: true, italic: true },
] as const;

/** Index into BASE_FONTS for a weight/slant pair. */
const faceIndex = (bold: boolean, italic: boolean): number => (bold ? 1 : 0) + (italic ? 2 : 0);

interface Placed {
  node: MindNode;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One emitted sheet: a horizontal band of the canvas, full width. */
interface Page {
  /** 0-based band, top to bottom. */
  band: number;
  /** 1-based, as printed. The index sheet, when present, is page 1. */
  number: number;
  /** World Y the band starts at; it runs to `top + height`. */
  top: number;
  height: number;
  left: number;
  width: number;
  col: number;
  row: number;
  /** Topics whose box INTERSECTS the band — a straddling topic is on both. */
  nodes: Placed[];
}

/**
 * One asset's pixels, ready to become an image XObject.
 *
 * Two encodings, because PDF has exactly two that cost nothing to produce:
 * `jpeg` is embedded byte-for-byte through DCTDecode, and `rgb` is deflated
 * here into a FlateDecode image. A caller that cannot hand over original JPEG
 * bytes decodes to RGB and lets this file compress it.
 *
 * `alpha` is separate because a PDF image has no alpha channel: transparency
 * is a second, greyscale image referenced as the /SMask. Without it a logo
 * with a cut-out background is composited as its bounding box, which reads as
 * a white slab over the branch it sits on.
 */
export interface PdfImageSource {
  /** Pixel size of the DATA — not the size the topic draws it at. */
  w: number;
  h: number;
  /** DCTDecode: the asset's own JPEG bytes, untouched. */
  jpeg?: Uint8Array;
  /** FlateDecode: w * h * 3 bytes, 8-bit RGB, row-major, no padding. */
  rgb?: Uint8Array;
  /** w * h bytes of opacity, 0 transparent .. 255 opaque. Becomes an /SMask. */
  alpha?: Uint8Array;
}

export interface PdfExportOptions {
  measurer: TextMeasurer;
  /**
   * Fill and text colour per node, resolved by the RENDERER — branch palettes
   * live there, and recomputing them here would be a second source of truth.
   */
  colorOf: (nodeId: string) => { fill: string; text: string } | null;
  /** Connector colour for a child node (its branch colour). */
  linkColorOf: (nodeId: string) => string;
  /** Outline per node, resolved by the renderer (`Renderer.nodeBorder`).
   *  Absent = the exporter's own fallback (theme hairline, custom outline
   *  only when colour and width are both set). */
  borderOf?: (nodeId: string) => ResolvedBorder | null;
  /** Colour for a relationship (its own, else the theme's accent). */
  relColorOf?: (relId: string) => string;
  /**
   * The pixels of an asset, in one of the two forms a PDF can carry.
   *
   * The contract this replaces took JPEG only and reported everything else
   * missing. That was not a small gap: an image pasted from a browser or cut
   * with a screenshot tool is a PNG, so the common case was the one that
   * silently vanished from the file.
   */
  imageBytes?: (assetId: string) => Promise<PdfImageSource | null>;
  /** Paper, in points. A name from PAGE_SIZES or an explicit size. Default A1
   *  landscape — the page size IS the readability control, see PAGE_SIZES. */
  page?: PageSizeName | { w: number; h: number };
  margin?: number;
  /** Ceiling on the fitted scale. Default PT_PER_UNIT (true size). */
  maxPtPerUnit?: number;
  /** Prepend an index sheet. Default false: the sheets are one column read top
   *  to bottom, so their order needs no explaining. */
  index?: boolean;
  /** Page background. Pass null to leave the paper white. */
  background?: string | null;
  /** Editor surfaces and grid, while keeping text and geometry vector. */
  theme?: RenderTheme;
  grid?: boolean;
  /** Phone reading: true-size two-dimensional windows, with a linked overview. */
  layout?: "print" | "phone";
}

export interface PdfExportResult {
  blob: Blob;
  nodes: number;
  images: number;
  /** Drawing operators across every page. */
  ops: number;
  bytes: number;
  /** Sheets in the file, index included. */
  pages: number;
  /** Sheets carrying map — `pages` minus the index. */
  mapPages: number;
  /** The fitted scale, in points per world unit. */
  scale: number;
  /** Topics drawn on two sheets because they straddle a cut. Not a fault: it
   *  is what makes the cut seamless. */
  split: number;
  pageW: number;
  pageH: number;
  ms: number;
  report: ExportReport;
}

const latin1 = (s: string): Uint8Array => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
};

/**
 * Unicode -> WinAnsi for the characters WinAnsi keeps in 0x80-0x9F, which
 * Latin-1 leaves undefined. Every one of them used to land on "?" — the em
 * dash most visibly, because prose written anywhere but a code editor is full
 * of them and "things?possessions" reads as corruption, not as a font limit.
 */
const WIN_ANSI_HIGH: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85,
  0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a,
  0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92,
  0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
  0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c,
  0x017e: 0x9e, 0x0178: 0x9f,
};

/**
 * Characters with no WinAnsi equivalent and no accent to strip, spelled with
 * glyphs Helvetica does have. Deliberately short: it covers what a mind map
 * actually contains — the other two bullet levels, and the arrows people
 * type into a title — and anything else still degrades to "?".
 */
const ASCII_FALLBACK: Record<string, string> = {
  "◦": "o", "▪": "-", "●": "•", "⁃": "-",
  "→": "->", "←": "<-", "↔": "<->", "⇒": "=>",
  "≤": "<=", "≥": ">=", "≠": "!=", "×": "x",
  "‑": "-", "−": "-", "″": '"', "′": "'",
};

/** Characters no encoding step could represent. Reported, never swallowed. */
let unmappable = 0;

/**
 * One character as WinAnsi.
 *
 * Order matters: a character WinAnsi HAS is emitted as itself (é stays é),
 * and only one it lacks is decomposed and stripped of its accents. That is
 * what gets the diacritics off "śūnyatā" instead of leaving "??ny?t?" —
 * readable, honestly lossy, and confined to scripts the base-14 fonts were
 * never going to carry. Embedding a font is what makes it exact; this is what
 * makes it legible today.
 */
function winAnsi(ch: string): string {
  const cp = ch.codePointAt(0) ?? 0;
  if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return ch;
  const mapped = WIN_ANSI_HIGH[cp];
  if (mapped !== undefined) return String.fromCharCode(mapped);
  const bare = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (bare !== ch && bare.length > 0) {
    const out = [...bare].map(winAnsi).join("");
    if (!out.includes("?")) return out;
  }
  const spelled = ASCII_FALLBACK[ch];
  if (spelled !== undefined) return spelled;
  unmappable++;
  return "?";
}

/** The WinAnsi form of a string — what the file will actually contain, and so
 *  what its advance has to be measured from. */
const winAnsiText = (s: string): string => [...s].map(winAnsi).join("");

/** PDF string literal, from an already-encoded string: three special bytes. */
const pdfEscape = (s: string): string => s.replace(/[\\()]/g, (c) => `\\${c}`);

/** Encode and escape in one step, for text that is not separately measured. */
const pdfStr = (s: string): string => pdfEscape(winAnsiText(s));

/** WinAnsi byte -> the Unicode character it draws, for the 0x80-0x9F block. */
const WIN_ANSI_UNICODE = new Map<number, string>(
  Object.entries(WIN_ANSI_HIGH).map(([cp, byte]) => [byte, String.fromCodePoint(Number(cp))]),
);

const FIRST_CHAR = 32;
const LAST_CHAR = 255;
/** Font size the width table is measured at. Widths are 1/1000 em, and a
 *  thousand-pixel em makes the division exact enough to round cleanly. */
const WIDTH_EM = 1000;

/**
 * The advance widths the file DECLARES, in 1/1000 em, measured with R-node's
 * own measurer.
 *
 * This is the piece that makes a mixed-style line come out right, and it is
 * worth being explicit about why. A viewer draws each Tj at the position we
 * state and then advances by the width in this array — /Widths takes
 * precedence over the font program's own metrics. Declare nothing and the
 * viewer advances by HELVETICA's widths while every x we computed came from
 * SEGOE UI's, so each style change lands a few percent off: gaps before a bold
 * phrase, a closing bracket printed over the italic word before it, an
 * underline longer than the text it belongs to. All three were visible in the
 * export this replaces.
 *
 * Declaring our own widths inverts the relationship. The glyph shapes are
 * still Helvetica's, but they are SPACED exactly as the canvas spaced them, so
 * the page reproduces the layout the map was measured with instead of
 * approximating it. That also retires the centring caveat: a line we centre by
 * our measured width is now centred where we put it.
 *
 * What it does not fix is the shapes themselves — Helvetica letters at Segoe
 * UI advances are marginally loose or tight per glyph. Embedding the real font
 * is still the exact answer; this makes the layout right in the meantime.
 */
function widthTable(measurer: TextMeasurer, bold: boolean, italic: boolean): number[] {
  const style = {
    fontSize: WIDTH_EM,
    fontFamily: FONT_STACK,
    fontWeight: bold ? 700 : 400,
    italic,
  };
  const out: number[] = [];
  for (let code = FIRST_CHAR; code <= LAST_CHAR; code++) {
    // 0x80-0x9F are WinAnsi's own additions: measure the character they DRAW,
    // not the control code that shares their byte.
    const ch =
      code >= 0x80 && code <= 0x9f ? WIN_ANSI_UNICODE.get(code) : String.fromCharCode(code);
    // An undefined slot draws nothing and must advance by nothing.
    out.push(ch === undefined ? 0 : Math.round(measurer.measure(ch, style).width));
  }
  return out;
}

/**
 * A non-embedded descriptor, which /Widths needs to be taken seriously.
 *
 * No /FontFile: these are the standard fourteen, and a viewer supplies the
 * program. The numbers are Helvetica's real ones, because they describe the
 * glyphs being drawn; only the ADVANCES are ours.
 */
const fontDescriptor = (base: string, bold: boolean, italic: boolean): string =>
  `<< /Type /FontDescriptor /FontName /${base} /Flags ${italic ? 96 : 32} ` +
  `/FontBBox [-166 -225 1000 931] /ItalicAngle ${italic ? -12 : 0} ` +
  `/Ascent 718 /Descent -207 /CapHeight 718 /StemV ${bold ? 140 : 88} >>`;

function rgb(color: string): string {
  const css = color.trim();
  // rgb()/rgba() as well as hex, because a run colour can arrive from a paste
  // rather than from the palette, and falling through to the grey below turns
  // a coloured phrase into a grey one with nothing to show it happened.
  const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(css);
  if (fn) {
    return [1, 2, 3]
      .map((i) => (Math.min(255, Math.max(0, Number(fn[i]))) / 255).toFixed(3))
      .join(" ");
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(css);
  if (!hex) return "0.5 0.5 0.5";
  let h = hex[1];
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const v = (i: number): string => (parseInt(h.slice(i, i + 2), 16) / 255).toFixed(3);
  return `${v(0)} ${v(2)} ${v(4)}`;
}

const f = (v: number): string => {
  const r = Math.round(v * 100) / 100;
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

/**
 * The connector curve, with the renderer's exact control points — a curve that
 * merely looks similar shows up as every line meeting its box at a slightly
 * wrong angle.
 */
function connectorCurve(parent: Placed, child: Placed, sheet: Sheet, resolve: ResolveImage): Bezier3 {
  const st = sheet.structure;
  const childLeft = child.x + child.w / 2 < parent.x + parent.w / 2;
  // A picture hung over the connector's end: the line meets its outer edge.
  const pc = connectorBox(parent, resolve), kc = connectorBox(child, resolve);
  let sx: number, sy: number, ex: number, ey: number;
  if (
    child.y > parent.y + parent.h - 1 &&
    st.structureType !== "mindmap" &&
    !(st.structureType === "logic" && st.orientation !== "vertical")
  ) {
    sx = parent.x + parent.w / 2;
    sy = parent.y + parent.h + pc.bottom;
    ex = child.x + child.w / 2;
    ey = child.y - kc.top;
  } else {
    sx = childLeft ? parent.x - pc.left : parent.x + parent.w + pc.right;
    sy = parent.y + parent.h / 2;
    ex = childLeft ? child.x + child.w + kc.right : child.x - kc.left;
    ey = child.y + child.h / 2;
  }
  const dx = Math.abs(ex - sx);
  return {
    p0: { x: sx, y: sy },
    p1: { x: sx + (childLeft ? -dx * 0.45 : dx * 0.45), y: sy },
    p2: { x: ex + (childLeft ? dx * 0.45 : -dx * 0.45), y: ey },
    p3: { x: ex, y: ey },
  };
}


/** Per-page coordinate transform: world down-positive to PDF up-positive. */
interface Frame {
  X: (x: number) => number;
  Y: (y: number) => number;
  s: number;
}

export async function sheetToPdf(sheet: Sheet, opts: PdfExportOptions): Promise<PdfExportResult> {
  const t0 = performance.now();
  // Per export, not per process: the count belongs to the file being written.
  unmappable = 0;
  // One table per face, measured once and used for BOTH halves of the job:
  // the /Widths the file declares, and every x this exporter computes. They
  // have to be the same numbers or the two disagree by a few percent per
  // style change, which is exactly the drift they exist to remove.
  const widths = BASE_FONTS.map((ft) => widthTable(opts.measurer, ft.bold, ft.italic));
  /**
   * How far an already-encoded string advances at `size`, under the widths
   * this file declares. Not `measurer.measure` on the ORIGINAL text: what the
   * viewer advances by is the sum over the WinAnsi bytes it receives, and a
   * transliterated word is not the word that was measured.
   */
  const advance = (encoded: string, bold: boolean, italic: boolean, size: number): number => {
    const table = widths[faceIndex(bold, italic)];
    let sum = 0;
    for (let i = 0; i < encoded.length; i++) {
      const code = encoded.charCodeAt(i);
      if (code >= FIRST_CHAR && code <= LAST_CHAR) sum += table[code - FIRST_CHAR];
    }
    return (sum / WIDTH_EM) * size;
  };
  const phone = opts.layout === "phone";
  const paper = typeof opts.page === "string" ? PAGE_SIZES[opts.page] : opts.page ?? (phone ? { w:595.28,h:841.89 } : PAGE_SIZES.A1);
  const margin = opts.margin ?? (phone ? 20 : DEFAULT_MARGIN);
  const withIndex = phone || opts.index === true;
  const placed = placeAll(sheet, opts.measurer);
  // Elbow arrows go around the same boxes as on screen.
  const routeOf = (rel: Relationship, a: Box, b: Box): RelRoute => {
    const env: RouteEnv = routeEnv(sheet, placed, rel);
    return relationshipRoute(rel, a, b, env.obstacles, env.origin);
  };
  const resolveImage = imageResolver(sheet);

  if (placed.length === 0) {
    const blob = new Blob([emptyPdf(paper)] as BlobPart[], { type: "application/pdf" });
    const report = buildReport({
      format: "pdf", sheet, ms: 0, bytes: blob.size,
      emitted: {}, honoured: [], units: {},
      selfCheck: { ok: true, detail: "empty map: one blank page" },
    });
    return {
      blob, nodes: 0, images: 0, ops: 0, bytes: blob.size, pages: 1, mapPages: 0,
      scale: 0, split: 0, pageW: paper.w, pageH: paper.h, ms: 0, report,
    };
  }

  // --- world bounds ---------------------------------------------------------
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  // Each topic's box with what is drawn past it: border pictures, pen strokes.
  const areas = new Map<Placed, Box>(placed.map((p) => {
    const o = drawnOutsets(p, p.node, resolveImage, sideOutsets(p, p.node, resolveImage));
    return [p, o ? { x: p.x - o.left, y: p.y - o.top, w: p.w + o.left + o.right, h: p.h + o.top + o.bottom } : p];
  }));
  const areaOf = (p: Placed): Box => areas.get(p) ?? p;
  for (const p of areas.values()) {
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + p.w); maxY = Math.max(maxY, p.y + p.h);
  }
  const pad = 20;
  minX -= pad; minY -= pad; maxX += pad; maxY += pad;
  const worldW = maxX - minX;
  const worldH = maxY - minY;

  // --- the scale, then the bands --------------------------------------------
  // ONE scale for the whole document, derived from the WIDTH: the map is never
  // cut vertically, so the page must hold all of it across. Capped at true size
  // so a narrow map keeps its printed dimensions instead of being blown up.
  const usableWpt = paper.w - margin * 2;
  const usableHpt = paper.h - margin * 2;
  const s = phone ? PT_PER_UNIT : Math.min(opts.maxPtPerUnit ?? PT_PER_UNIT, usableWpt / worldW);

  // The band each sheet shows, in world units. Full width, always.
  const bandH = usableHpt / s;
  const bandCount = Math.max(1, Math.ceil(worldH / bandH));

  // A topic is on every band its box INTERSECTS, not the one holding its
  // centre. That is what makes the cut seamless: a topic across a boundary is
  // drawn on both sheets, each clipping it to its own half, and the two halves
  // meet exactly. Deciding by centre drew it once and clipped the overhang
  // away, which left a hole on the neighbouring sheet.
  const pages: Page[] = [];
  let split = 0;
  if(phone) {
    const windows=phoneMapPages({x:minX,y:minY,w:worldW,h:worldH},placed,usableWpt/s,bandH);
    for(const window of windows) pages.push({...window,band:window.row,number:pages.length+2,nodes:placed.filter(q=>{const p=areaOf(q);return p.x<window.left+window.width && p.x+p.w>window.left && p.y<window.top+window.height && p.y+p.h>window.top;})});
  }
  for (let band = 0; !phone && band < bandCount; band++) {
    const top = minY + band * bandH;
    const nodes = placed.filter((q) => { const p = areaOf(q); return p.y < top + bandH && p.y + p.h > top; });
    pages.push({ band, top, height: bandH, left:minX,width:worldW,col:0,row:band, number: pages.length + (withIndex ? 2 : 1), nodes });
  }
  for (const p of placed) {
    const first = Math.floor((p.y - minY) / bandH);
    const last = Math.floor((p.y + p.h - minY - 1e-9) / bandH);
    if (last > first) split++;
  }

  // The world-to-paper transform is GLOBAL in x: the same world x lands on the
  // same paper x on every sheet, which is what "elements keep their canvas
  // position" means. A map narrower than the sheet is centred, not stretched.
  const offX = phone ? margin : margin + (usableWpt - worldW * s) / 2;

  // --- images ---------------------------------------------------------------
  // Declared once as XObjects and referenced by name from every page that
  // draws them: the bytes appear in the file exactly once however many topics
  // (or sheets) show the picture.
  const xobjects: {
    name: string;
    w: number;
    h: number;
    /** Already in its final encoding: JPEG bytes, or deflated RGB. */
    body: Uint8Array;
    filter: "DCTDecode" | "FlateDecode";
    /** Deflated 8-bit grey over the same pixel grid, when the asset has alpha. */
    smask?: Uint8Array;
  }[] = [];
  const xobjByAsset = new Map<string, string>();
  let imagesMissing = 0;
  let imagesDeflated = 0;
  let imagesMasked = 0;
  if (opts.imageBytes) {
    const ids = new Set<string>();
    for (const p of placed) {
      const pos = positionedImageSlots(p, p.node, resolveImage);
      for (const it of pos.items) ids.add(it.id);
      for (const c of pos.cells) if (c.id) ids.add(c.id);
      for (const r of sideImageRects(p, p.node, resolveImage)) ids.add(r.item.id);
    }
    for (const id of ids) {
      const src = await opts.imageBytes(id);
      if (!src || (!src.jpeg && !src.rgb)) {
        imagesMissing++;
        continue;
      }
      const name = `Im${xobjects.length}`;
      // The mask is deflated whatever the colour encoding is — an /SMask is an
      // image in its own right, and a DCTDecode picture may carry a
      // FlateDecode one.
      const smask = src.alpha ? zlibSync(src.alpha) : undefined;
      if (smask) imagesMasked++;
      if (src.jpeg) {
        xobjects.push({ name, w: src.w, h: src.h, body: src.jpeg, filter: "DCTDecode", smask });
      } else {
        imagesDeflated++;
        xobjects.push({ name, w: src.w, h: src.h, body: zlibSync(src.rgb!), filter: "FlateDecode", smask });
      }
      xobjByAsset.set(id, name);
    }
  }

  const byId = new Map(placed.map((p) => [p.node.id, p]));
  // The same boxes the canvas draws: members' whole branches, nested groups
  // inside their parents, room for the title tab.
  const groupGeo = groupBoxes(sheet, byId);
  let ops = 0;
  let images = 0;
  const fontSizes: number[] = [];
  let activePage: Page | null = null;
  const intersectsPage = (r: {x:number;y:number;w:number;h:number}): boolean => !phone || !activePage || (r.x<activePage.left+activePage.width && r.x+r.w>activePage.left && r.y<activePage.top+activePage.height && r.y+r.h>activePage.top);

  // -------------------------------------------------------------------------
  // Drawing
  // -------------------------------------------------------------------------

  const theme = opts.theme ?? THEMES.light;
  const alphaStates = new Map<number, string>();
  const opacityCommand = (color: string, opacity = 1): string => {
    const match = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\s*\)$/i.exec(color);
    const value = Math.max(0,Math.min(1,(match ? Number(match[1]) : 1)*opacity));
    let name=alphaStates.get(value);
    if(!name) {name=`A${alphaStates.size}`;alphaStates.set(value,name);}
    return `/${name} gs`;
  };
  const roundedPath = (x: number, y: number, w: number, h: number, radius: number, fr: Frame): string => {
    const r = Math.max(0, Math.min(radius, w / 2, h / 2)), k = r * 0.5522847498;
    const M = (a: number, b: number) => `${f(fr.X(a))} ${f(fr.Y(b))} m`;
    const L = (a: number, b: number) => `${f(fr.X(a))} ${f(fr.Y(b))} l`;
    const C = (a: number,b: number,c: number,d: number,e: number,g: number) => `${f(fr.X(a))} ${f(fr.Y(b))} ${f(fr.X(c))} ${f(fr.Y(d))} ${f(fr.X(e))} ${f(fr.Y(g))} c`;
    return [M(x+r,y),L(x+w-r,y),C(x+w-r+k,y,x+w,y+r-k,x+w,y+r),L(x+w,y+h-r),C(x+w,y+h-r+k,x+w-r+k,y+h,x+w-r,y+h),L(x+r,y+h),C(x+r-k,y+h,x,y+h-r+k,x,y+h-r),L(x,y+r),C(x,y+r-k,x+r-k,y,x+r,y),"h"].join("\n");
  };
  const boxPath = (r: {x:number;y:number;w:number;h:number}, shape: string, corner: number, fr: Frame): string => {
    const {x,y,w,h} = r;
    if (isDiagramShape(shape)) return pdfPathOps(diagramShapePath(shape,x,y,w,h).outline, fr.X, fr.Y, f);
    if (shape === "diamond" || shape === "hexagon") {
      const points = shape === "diamond" ? [[x+w/2,y],[x+w,y+h/2],[x+w/2,y+h],[x,y+h/2]] : [[x+w*.25,y],[x+w*.75,y],[x+w,y+h/2],[x+w*.75,y+h],[x+w*.25,y+h],[x,y+h/2]];
      return points.map(([a,b],i)=>`${f(fr.X(a))} ${f(fr.Y(b))} ${i ? "l" : "m"}`).join("\n")+" h";
    }
    if (shape === "circle") {
      const radius=Math.max(w,h)/2;
      return roundedPath(x+w/2-radius,y+h/2-radius,radius*2,radius*2,radius,fr);
    }
    return roundedPath(x,y,w,h,shape === "rect" ? 0 : shape === "capsule" ? h/2 : Math.max(0,corner),fr);
  };
  /** A group outline as a closed path: the canvas's shapes, point for point. */
  const groupPath = (g: Group, b: {x:number;y:number;w:number;h:number}, fr: Frame): string => {
    if (g.shape === "wave") {
      const pts=wavePoints(b);
      return pts.map((p,i)=>`${f(fr.X(p.x))} ${f(fr.Y(p.y))} ${i ? "l" : "m"}`).join("\n")+" h";
    }
    return roundedPath(b.x,b.y,b.w,b.h,groupRadius(g.shape),fr);
  };
  const drawBox = (cmds: string[], p: Placed, fill: string, fr: Frame): void => {
    const shape = p.node.style.shape ?? "rounded";
    const corner = p.node.style.cornerRadius??10;
    // The renderer's outline when the caller supplies it; otherwise the rule
    // this exporter had before outlines were resolved in one place.
    const border = opts.borderOf ? opts.borderOf(p.node.id) : legacyBorder(p);
    if (shape === "none" && !border) return;
    // An outlined text-only topic gets the default box, as on the canvas.
    const outlined = shape === "none" ? "rounded" : shape;
    const path = boxPath(p, outlined, corner, fr);
    cmds.push("q");
    // The item's own opacity scales its box (fill and outline), as on screen.
    const alpha = p.node.style.opacity ?? 1;
    if (shape !== "none" && fill !== "transparent" && fill !== "none") cmds.push(opacityCommand(fill, alpha),`${rgb(fill)} rg`,path,"f");
    if (border) {
      const dash=`[${border.dash.map(d=>f(d*fr.s)).join(" ")}]`;
      cmds.push(opacityCommand(border.color, alpha),`${rgb(border.color)} RG`,`${border.cap === "round" ? 1 : 0} J`,`${dash} 0 d`);
      if (border.double) {
        const t=border.width/3;
        cmds.push(`${f(t*fr.s)} w`);
        for (const d of [t,-t]) cmds.push(boxPath({x:p.x-d,y:p.y-d,w:p.w+d*2,h:p.h+d*2},outlined,corner+d,fr),"S");
      } else cmds.push(`${f(border.width*fr.s)} w`,path,"S");
      // A diagram shape's inner linework (cylinder rim, process bars, note fold).
      if (isDiagramShape(outlined)) {
        const detail = diagramShapePath(outlined,p.x,p.y,p.w,p.h).detail;
        if (detail.length) cmds.push(pdfPathOps(detail, fr.X, fr.Y, f),"S");
      }
    }
    cmds.push("Q"); ops+=8;
  };
  const legacyBorder = (p: Placed): ResolvedBorder | null => {
    const s=p.node.style;
    if (s.shape === "none") return null;
    if (s.borderWidth && s.stroke && s.stroke!=="transparent") return {color:s.stroke,width:s.borderWidth,...borderDash(s.borderStyle,s.borderWidth),double:false};
    return opts.theme ? {color:theme.nodeBorder,width:1,dash:[],cap:"butt",double:false} : null;
  };

  const plainText = (cmds: string[], text: string, x: number, baseline: number, size: number, color: string, fr: Frame, bold=false, maxWidth?: number): void => {
    const encoded=winAnsiText(text), width=advance(encoded,bold,false,size);
    const stretch=maxWidth && width>maxWidth ? maxWidth/width : 1;
    cmds.push("BT",`/${bold ? "F2" : "F1"} ${f(size*fr.s)} Tf`,`${rgb(color)} rg`,`${f(stretch)} 0 0 1 ${f(fr.X(x))} ${f(fr.Y(baseline))} Tm`,`(${pdfEscape(encoded)}) Tj`,"ET");
    fontSizes.push(size*fr.s);ops+=6;
  };

  const drawFreeform = (cmds: string[], p: Placed, fr: Frame): void => {
    // A diagram's page is the paper, not a canvas box: no frame, no "Freeform",
    // no "Double-click to add..." hint.
    if (isDiagramPage(sheet, p.node.id)) return;
    const box=p.node.style.container;
    // As on screen: a freeform topic is white paper, a container keeps its tint.
    const fill=p.node.style.fill??(box ? theme.freeformFill??theme.background : paperColor(theme));
    if (box) {
      // A diagram container, as on screen: header band, no grid, centred title.
      const path=roundedPath(p.x,p.y,p.w,p.h,p.node.style.shape==="rect"?0:8,fr), stroke=p.node.style.stroke??theme.nodeBorder;
      cmds.push("q");
      if (fill!=="transparent"&&fill!=="none") cmds.push(opacityCommand(fill),`${rgb(fill)} rg`,path,"f");
      if (box.headerFill&&box.headerFill!=="transparent") cmds.push(opacityCommand(box.headerFill),`${rgb(box.headerFill)} rg`,`${f(fr.X(p.x))} ${f(fr.Y(p.y+FREEFORM_HEADER))} ${f(p.w*fr.s)} ${f(FREEFORM_HEADER*fr.s)} re`,"f");
      cmds.push(opacityCommand(stroke),`${rgb(stroke)} RG`,`${f((p.node.style.borderWidth??1)*fr.s)} w`,path,"S");
      if (box.headerFill) cmds.push(`${f(fr.X(p.x))} ${f(fr.Y(p.y+FREEFORM_HEADER))} m ${f(fr.X(p.x+p.w))} ${f(fr.Y(p.y+FREEFORM_HEADER))} l`,"S");
      cmds.push("Q");
      const title=p.node.title, size=p.node.style.fontSize??13;
      const width=advance(winAnsiText(title),true,false,size);
      const x=p.node.style.align==="left"?p.x+10:p.x+Math.max(10,(p.w-Math.min(width,p.w-20))/2);
      if (title) plainText(cmds,title,x,p.y+FREEFORM_HEADER/2+size*0.35,size,p.node.style.textColor??theme.text,fr,true,p.w-20);
      ops+=10;
      return;
    }
    const path=roundedPath(p.x,p.y,p.w,p.h,12,fr);
    cmds.push("q",opacityCommand(fill),`${rgb(fill)} rg`,path,"f",opacityCommand(p.node.style.stroke??theme.nodeBorder),`${rgb(p.node.style.stroke??theme.nodeBorder)} RG`,`${f((p.node.style.borderWidth??1)*fr.s)} w`,path,"S","Q");
    // No inner grid: the editor stopped drawing one inside canvases.
    if(!p.node.childrenIds.length&&!inkStrokes(p.node.style).length) plainText(cmds,"Double-click to add text or a shape. Drop nodes, text or images here.",p.x+18,p.y+FREEFORM_HEADER+32.5,13,theme.textMuted,fr,false,p.w-36);
    ops+=12;
  };

  /**
   * The title, transcribed from the SVG exporter's placement — same maxW, same
   * gap-then-baseline order, same left-vs-centre rule, same middle column
   * between the top/bottom images and the side ones.
   *
   * A line is emitted as one Tj per STYLE RUN, because a Tj cannot change face
   * or colour mid-string. Per LINE is the version this replaces: it
   * concatenated the segments and drew them in one face at one size, so a
   * title that was half bold came out uniformly regular, every colour but the
   * topic's was lost, and underlines and bullets were never drawn at all.
   * Grouping rather than one Tj per token is only economy — `wrapRunLines`
   * returns a segment per word, and a title of forty words would be forty
   * placements where four will do.
   *
   * Every x here, the group offsets and the centring by `line.width` alike,
   * is arithmetic on OUR measurements — which is sound only because the file
   * declares those same measurements as its /Widths. Read `widthTable` before
   * changing either side: they are one mechanism, and metrics that disagree
   * with the ones the viewer is given put every style change a few percent
   * out.
   */
  const drawTitle = (cmds: string[], p: Placed, color: string, fr: Frame): void => {
    const n = p.node;
    const size = n.style.fontSize ?? 14;
    const padNode = n.style.padding ?? 10;
    const pos = positionedImageSlots(p, n, resolveImage);
    const maxW = Math.max(20, p.w - padNode * 2 - TEXT_INSET - pos.sidePadW);
    const lines = wrapRunLines(nodeRuns(n.title, n.titleRuns), maxW, opts.measurer, n.style);
    if (lines.length === 0) return;

    let totalH = 0;
    for (const line of lines) totalH += (line.height ?? size * LINE_HEIGHT_FACTOR) + (line.gapPx ?? 0);
    // From the INSETS, not re-derived from the slots — same reason as the SVG
    // export and the canvas: a gallery grid reserves from the bottom too, and
    // only the insets account for it.
    const topBlock = pos.insets.top;
    const botBlock = pos.insets.bottom;
    const midH = topBlock + totalH + botBlock;
    const startY = p.y + padNode + topBlock + Math.max(0, (p.h - padNode * 2 - midH) / 2);
    const startX = p.x + padNode + pos.insets.left;

    // The node-level switches OR into every run, exactly as the canvas and the
    // SVG resolve them: a bold topic makes every run bold, and a run can add
    // bold to a regular topic, but neither can take it away.
    const baseWeight = n.style.fontWeight ?? 400;
    const nodeItalic = n.style.italic ?? false;
    const nodeUnderline = n.style.underline ?? false;
    const strike = n.style.strikethrough ?? false;
    const faceOf = (
      r: TextRun,
    ): { size: number; bold: boolean; italic: boolean; color: string; underline: boolean } => ({
      size: r.fontSize ?? size,
      bold: (r.bold ?? false) || baseWeight >= 700,
      italic: (r.italic ?? false) || nodeItalic,
      color: r.color ?? color,
      underline: (r.underline ?? false) || nodeUnderline,
    });
    /** Two adjacent segments share a Tj only when every one of these agrees. */
    const keyOf = (r: TextRun): string => {
      const a = faceOf(r);
      return `${a.size}|${a.bold ? 1 : 0}|${a.italic ? 1 : 0}|${a.color}|${a.underline ? 1 : 0}`;
    };

    // A rule is a PATH, and a path operator inside BT/ET is a malformed
    // stream: they are collected here and filled once the text object closes.
    const rules: string[] = [];

    /** One line's segments, laid down left to right from `x0`. */
    const lay = (segs: { text: string; run: TextRun }[], x0: number, baselineY: number): void => {
      let i = 0;
      let x = x0;
      while (i < segs.length) {
        const source = segs[i].run;
        const key = keyOf(source);
        let text = "";
        while (i < segs.length && keyOf(segs[i].run) === key) text += segs[i++].text;
        const a = faceOf(source);
        // The advance comes from the declared widths, never from the measurer
        // directly: this x has to be the x the viewer reaches after the
        // previous group, and the viewer only knows what /Widths told it.
        const encoded = winAnsiText(text);
        const w = advance(encoded, a.bold, a.italic, a.size);
        if (text.trim() !== "") {
          const pt = Math.max(0.01, a.size * fr.s);
          fontSizes.push(pt);
          cmds.push(
            `/${BASE_FONTS[faceIndex(a.bold, a.italic)].name} ${f(pt)} Tf`,
            `${rgb(a.color)} rg`,
            `1 0 0 1 ${f(fr.X(x))} ${f(fr.Y(baselineY))} Tm`,
            `(${pdfEscape(encoded)}) Tj`,
          );
          ops += 4;
          // The offsets the canvas strokes them at: underline 0.1em below the
          // baseline, strikethrough 0.28em above it.
          for (const [on, dy] of [
            [a.underline, a.size * 0.1],
            [strike, -a.size * 0.28],
          ] as [boolean, number][]) {
            if (!on || w <= 0) continue;
            const th = Math.max(0.15, a.size * 0.06 * fr.s);
            rules.push(
              `${rgb(a.color)} rg`,
              `${f(fr.X(x))} ${f(fr.Y(baselineY + dy))} ${f(w * fr.s)} ${f(th)} re f`,
            );
            ops += 2;
          }
        }
        x += w;
      }
    };

    cmds.push("BT");
    ops += 1;
    let yCursor = startY;
    for (const line of lines) {
      const lh = line.height ?? size * LINE_HEIGHT_FACTOR;
      yCursor += line.gapPx ?? 0;
      const baselineY = yCursor + (line.baseline ?? lh * 0.8);
      const indent = line.indent ?? 0;
      // The marker sits in its own fixed-width column, ahead of the text
      // column. It was not drawn at all before: a bulleted list arrived in the
      // PDF as unmarked paragraphs indented for no visible reason.
      if (line.bullet) {
        lay([{ text: line.bullet.char, run: line.bullet.run }], startX + line.bullet.x, baselineY);
      }
      const isList = indent > 0 || !!line.bullet;
      const x = startX + (n.style.align === "left" || isList ? indent : (maxW - line.width) / 2);
      // Trailing whitespace is excluded from line.width (as CSS does when
      // centring), so emitting it would push a centred line off by that much.
      const segs = [...line.segments];
      while (segs.length > 0 && segs[segs.length - 1].text.trim() === "") segs.pop();
      lay(segs, x, baselineY);
      yCursor += lh;
    }
    cmds.push("ET");
    ops += 1;
    if (rules.length > 0) cmds.push(...rules);
  };

  /**
   * The captions under a gallery topic's cells (T25). Its own text run rather
   * than part of drawTitle: the title is rich text laid out by `wrapRunLines`
   * under the §3 contract, and a caption is a plain single line at a fixed
   * size that must never be pulled into that machinery.
   *
   * Centred by measuring the string, because PDF has no text-anchor — the
   * canvas gets `textAlign = "center"` and the SVG gets `text-anchor`, so this
   * is the one painter that has to do the arithmetic itself.
   */
  const drawCaptions = (cmds: string[], p: Placed, color: string, fr: Frame): void => {
    const pos = positionedImageSlots(p, p.node, resolveImage);
    if (!pos.gallery || pos.gallery.captionH <= 0) return;
    const measure = (s: string): number =>
      opts.measurer.measure(s, { fontSize: GALLERY_CAPTION_SIZE, fontFamily: FONT_STACK }).width;
    // Wrapping uses the measurer (I9: the same function as the canvas and the
    // SVG); CENTRING uses the declared advance, because that is what the
    // viewer will lay down.
    let opened = false;
    for (const c of pos.cells) {
      if (!c.caption) continue;
      // Same wrap as the canvas and the SVG, from the same function (I9).
      const lines = captionLines(c.caption, c.w, measure);
      for (let i = 0; i < lines.length; i++) {
        const label = lines[i];
        if (!label) continue;
        if (!opened) {
          cmds.push("BT", `${rgb(color)} rg`);
          ops += 2;
          opened = true;
        }
        const pt = Math.max(0.01, GALLERY_CAPTION_SIZE * fr.s);
        fontSizes.push(pt);
        // Encoded once: winAnsiText counts what it could not represent, and
        // encoding the same caption twice would count it twice.
        const encoded = winAnsiText(label);
        const x = c.x + (c.w - advance(encoded, false, false, GALLERY_CAPTION_SIZE)) / 2;
        const y = c.captionY + GALLERY_CAPTION_SIZE + i * GALLERY_CAPTION_LINE_H;
        cmds.push(
          `/F1 ${f(pt)} Tf`,
          `1 0 0 1 ${f(fr.X(x))} ${f(fr.Y(y))} Tm`,
          `(${pdfEscape(encoded)}) Tj`,
        );
        ops += 3;
      }
    }
    if (opened) {
      cmds.push("ET");
      ops += 1;
    }
  };

  const drawImages = (cmds: string[], p: Placed, fr: Frame): void => {
    const pos = positionedImageSlots(p, p.node, resolveImage);

    // Gallery cells (T25). PDF has no "cover", so it is spelled out: clip to
    // the cell, then place the WHOLE picture oversized behind that window so
    // the visible part is the centred square. The normalised crop gives both
    // numbers directly — the full width is the cell divided by the fraction of
    // the source on show, and the picture's edge sits that fraction back.
    for (const c of pos.cells) {
      if(!intersectsPage(c)) continue;
      if (pos.gallery?.chart) {
        // Chart slot frame, behind the picture — the same muted square the
        // canvas paints, at the same opacity (CHART_SLOT_ALPHA).
        cmds.push(
          "q",
          opacityCommand(theme.textMuted, CHART_SLOT_ALPHA),
          `${rgb(theme.textMuted)} rg`,
          `${f(fr.X(c.x))} ${f(fr.Y(c.y + c.h))} ${f(c.w * fr.s)} ${f(c.h * fr.s)} re f`,
          "Q",
        );
        ops += 5;
      }
      const name = c.id ? xobjByAsset.get(c.id) : undefined;
      if (!name || !c.crop) continue;
      // `pic` is the painted rect: the cell itself for a gallery (cover), the
      // letterboxed rect inside it for a chart (contain, crop = whole source).
      const r = { ...c.pic, w: c.pic.w + (c.bleed?.r ?? 0), h: c.pic.h + (c.bleed?.b ?? 0) };
      const fullW = r.w / c.crop.sw;
      const fullH = r.h / c.crop.sh;
      const imgX = r.x - c.crop.sx * fullW;
      const imgTop = r.y - c.crop.sy * fullH;
      cmds.push(
        "q",
        `${f(fr.X(r.x))} ${f(fr.Y(r.y + r.h))} ${f(r.w * fr.s)} ${f(r.h * fr.s)} re W n`,
        `${f(fullW * fr.s)} 0 0 ${f(fullH * fr.s)} ${f(fr.X(imgX))} ${f(fr.Y(imgTop + fullH))} cm`,
        `/${name} Do`,
        "Q",
      );
      ops += 5;
      images++;
    }

    const border = sideImageRects(p, p.node, resolveImage).map((r) => ({ id: r.item.id, x: r.x, y: r.y, size: { w: r.w, h: r.h } }));
    for (const it of [...pos.items, ...border]) {
      if(!intersectsPage({x:it.x,y:it.y,w:it.size.w,h:it.size.h})) continue;
      const name = xobjByAsset.get(it.id);
      if (!name) continue;
      // cm places the unit square: width 0 0 height x y_bottom.
      cmds.push(
        "q",
        `${f(it.size.w * fr.s)} 0 0 ${f(it.size.h * fr.s)} ${f(fr.X(it.x))} ${f(fr.Y(it.y + it.size.h))} cm`,
        `/${name} Do`,
        "Q",
      );
      ops += 4;
      images++;
    }
  };

  const curveCmd = (b: Bezier3, fr: Frame): string =>
    `${f(fr.X(b.p0.x))} ${f(fr.Y(b.p0.y))} m ${f(fr.X(b.p1.x))} ${f(fr.Y(b.p1.y))} ` +
    `${f(fr.X(b.p2.x))} ${f(fr.Y(b.p2.y))} ${f(fr.X(b.p3.x))} ${f(fr.Y(b.p3.y))} c S`;

  /** One head — the shape the canvas and the SVG paint (layout/relationship.ts). */
  const arrowHead = (cmds: string[], shape: HeadShape | null, fr: Frame): void => {
    if (!shape) return;
    if (shape.kind === "circle") {
      // Four quarter arcs, the usual 0.5523 kappa approximation.
      const { c, r } = shape;
      const kk = 0.5523 * r;
      const P = (x: number, y: number): string => `${f(fr.X(x))} ${f(fr.Y(y))}`;
      cmds.push(
        `${P(c.x + r, c.y)} m ${P(c.x + r, c.y + kk)} ${P(c.x + kk, c.y + r)} ${P(c.x, c.y + r)} c ` +
          `${P(c.x - kk, c.y + r)} ${P(c.x - r, c.y + kk)} ${P(c.x - r, c.y)} c ` +
          `${P(c.x - r, c.y - kk)} ${P(c.x - kk, c.y - r)} ${P(c.x, c.y - r)} c ` +
          `${P(c.x + kk, c.y - r)} ${P(c.x + r, c.y - kk)} ${P(c.x + r, c.y)} c f`,
      );
    } else {
      const path = shape.pts.map((p, i) => `${f(fr.X(p.x))} ${f(fr.Y(p.y))} ${i ? "l" : "m"}`).join(" ");
      cmds.push(`${path} ${shape.fill ? "h f" : "S"}`);
    }
    ops += 1;
  };

  /**
   * Does a curve reach into this band?
   *
   * A cubic lies inside the convex hull of its control points, so the hull's
   * vertical extent is a conservative test — it can say yes to a curve that
   * only just misses, which costs four wasted operators and never drops a line
   * that should have been drawn. The earlier version tested the ENDPOINTS
   * instead, which silently lost every long connector passing straight through
   * a band on its way between two distant sheets.
   */
  const curveTouches = (b: Bezier3, top: number, height: number): boolean => {
    const lo = Math.min(b.p0.y, b.p1.y, b.p2.y, b.p3.y);
    const hi = Math.max(b.p0.y, b.p1.y, b.p2.y, b.p3.y);
    return lo < top + height && hi > top;
  };

  const drawRelationship = (
    cmds: string[],
    rel: Relationship,
    a: Box,
    b: Box,
    color: string,
    fr: Frame,
  ): void => {
    const route = routeOf(rel, a, b);
    const width = relWidth(rel);
    const line =
      route.path.kind === "curve"
        ? curveCmd(route.path.b, fr)
        : route.path.pts.map((p, i) => `${f(fr.X(p.x))} ${f(fr.Y(p.y))} ${i ? "l" : "m"}`).join(" ") + " S";
    cmds.push(
      `${f(Math.max(0.05, width * fr.s))} w`,
      "1 j",
      `${rgb(color)} RG`,
      rel.lineStyle === "dashed" ? "[7 5] 0 d" : rel.lineStyle === "dotted" ? "[2 4] 0 d" : "[] 0 d",
      line,
      "[] 0 d",
    );
    ops += 2;
    cmds.push(`${rgb(color)} rg`);
    const heads = relHeads(rel);
    const len = headLen(width);
    arrowHead(cmds, headShape(heads.end, route.end.from, route.end.tip, len), fr);
    arrowHead(cmds, headShape(heads.start, route.start.from, route.start.tip, len), fr);
    cmds.push("0 j");
    if (rel.label) {
      // The label chip, as the canvas paints it: on the background, centred.
      const lines = relLabelLines(rel.label);
      const widths = lines.map((l) => advance(winAnsiText(l), true, false, 12));
      const w = Math.max(...widths) + 10, h = relLabelHeight(lines.length);
      const x = route.mid.x, y = route.mid.y;
      cmds.push("q", `${rgb(opts.background ?? "#ffffff")} rg`, `${f(fr.X(x - w / 2))} ${f(fr.Y(y + h / 2))} ${f(w * fr.s)} ${f(h * fr.s)} re f`, "Q");
      lines.forEach((l, i) => plainText(cmds, l, x - widths[i] / 2, y + (i - (lines.length - 1) / 2) * REL_LABEL_LINE + 12 * 0.35, 12, color, fr, true, w));
      ops += 4;
    }
  };

  // -------------------------------------------------------------------------
  // One content stream per sheet
  // -------------------------------------------------------------------------

  const streams: Uint8Array[] = [];
  const pageImages: Set<string>[] = [];
  const navigation: {rect:number[];target:number}[][] = [];
  const overviewLinks: {rect:number[];target:number}[] = [];

  if (withIndex) {
    streams.push(zlibSync(latin1(buildIndexPage())));
    pageImages.push(new Set()); navigation.push(overviewLinks);
  }

  for (const pg of pages) {
    activePage=pg;
    // The x mapping does not mention the page: the same world x lands on the
    // same paper x on every sheet. Only y is banded.
    const fr: Frame = {
      s,
      X: (x) => offX + (x - pg.left) * s,
      Y: (y) => paper.h - margin - (y - pg.top) * s,
    };
    const cmds: string[] = [];
    if (opts.background) {
      cmds.push(`${rgb(opts.background)} rg`, `0 0 ${f(paper.w)} ${f(paper.h)} re f`);
      ops += 2;
    }
    // Clip to the usable area. This is what cuts a straddling topic cleanly in
    // two: the same box is drawn on both sheets and each keeps its own half.
    cmds.push("q", `${f(margin)} ${f(margin)} ${f(usableWpt)} ${f(usableHpt)} re W n`);

    if (opts.grid) {
      // Dots on the 40-unit lattice, as Renderer.drawGrid paints them: a
      // zero-length segment with round caps is a dot of the line width.
      cmds.push("q",`${rgb(theme.grid)} RG`,`${f(2.8*PT_PER_UNIT)} w`,"1 J");
      for(let x=Math.floor(pg.left/40)*40;x<=pg.left+pg.width;x+=40)
        for(let y=Math.floor(pg.top/40)*40;y<=pg.top+pg.height;y+=40) cmds.push(`${f(fr.X(x))} ${f(fr.Y(y))} m ${f(fr.X(x))} ${f(fr.Y(y))} l`);
      cmds.push("S","Q");
    }
    for(const p of pg.nodes) if(p.node.style.freeform) drawFreeform(cmds,p,fr);

    // Group tints under everything they enclose, outer groups first.
    if (opts.theme) for (const group of [...sheet.boundaries].sort((a,b)=>(groupGeo.get(b.id)?.covered.size??0)-(groupGeo.get(a.id)?.covered.size??0))) {
      const gb=groupGeo.get(group.id);
      if(!group.fill||!gb||group.link) continue; // links are invisible
      cmds.push("q",opacityCommand(group.fill,GROUP_FILL_ALPHA),`${rgb(group.fill)} rg`,groupPath(group,gb.box,fr),"f","Q");
      ops+=5;
    }

    // Connectors first, so every box paints over the line that reaches it.
    const vflags = getVisualFlags();
    const nodeDepth = (id: string): number => {
      let depth = 0;
      let cur: string | null = id;
      while (cur && cur !== sheet.rootNodeId && depth < 64) {
        cur = sheet.nodes[cur]?.parentId ?? null;
        depth++;
      }
      return cur === sheet.rootNodeId ? depth : 3;
    };
    cmds.push(`${f(Math.max(0.05, 1.7 * s))} w`);
    for (const p of placed) {
      if (!p.node.parentId) continue;
      const parent = byId.get(p.node.parentId);
      if (!parent || parent.node.style.freeform || (p.node.style.orbit && isOrbit(sheet, p.node))) continue;
      const curve = connectorCurve(parent, p, sheet, resolveImage);
      if (!curveTouches(curve, pg.top, pg.height) || (phone && (Math.max(curve.p0.x,curve.p1.x,curve.p2.x,curve.p3.x)<pg.left || Math.min(curve.p0.x,curve.p1.x,curve.p2.x,curve.p3.x)>pg.left+pg.width))) continue;
      const color = opts.linkColorOf(p.node.id);
      if (vflags.taper) {
        const st = sheet.structure;
        const vertical =
          p.y > parent.y + parent.h - 1 &&
          st.structureType !== "mindmap" &&
          !(st.structureType === "logic" && st.orientation !== "vertical");
        const { forward: fw, backward: bw } = connectorRibbon(
          curve.p0.x, curve.p0.y, curve.p1.x, curve.p1.y, curve.p2.x, curve.p2.y, curve.p3.x, curve.p3.y,
          nodeDepth(p.node.id),
          vertical
        );
        cmds.push(
          `${rgb(color)} rg`,
          `${f(fr.X(fw.x0))} ${f(fr.Y(fw.y0))} m ${f(fr.X(fw.cp1x))} ${f(fr.Y(fw.cp1y))} ${f(fr.X(fw.cp2x))} ${f(fr.Y(fw.cp2y))} ${f(fr.X(fw.x1))} ${f(fr.Y(fw.y1))} c ${f(fr.X(bw.x0))} ${f(fr.Y(bw.y0))} l ${f(fr.X(bw.cp1x))} ${f(fr.Y(bw.cp1y))} ${f(fr.X(bw.cp2x))} ${f(fr.Y(bw.cp2y))} ${f(fr.X(bw.x1))} ${f(fr.Y(bw.y1))} c h f`
        );
      } else {
        cmds.push(`${rgb(color)} RG`, curveCmd(curve, fr));
      }
      ops += 2;
    }

    // Diagram arrows (both ends inside a canvas) go over the boxes, as on screen.
    const paintRels = (over: boolean): void => {
      for (const rel of sheet.relationships) {
        if ((!!endpointFreeformOwner(sheet, rel.fromId) && !!endpointFreeformOwner(sheet, rel.toId)) !== over) continue;
        const a = byId.get(rel.fromId) ?? groupGeo.get(rel.fromId)?.box;
        const b = byId.get(rel.toId) ?? groupGeo.get(rel.toId)?.box;
        if (!a || !b) continue;
        const span = routeYRange(routeOf(rel, a, b));
        if (span.lo >= pg.top + pg.height || span.hi <= pg.top) continue;
        const color = opts.relColorOf ? opts.relColorOf(rel.id) : "#4f46e5";
        drawRelationship(cmds, rel, a, b, color, fr);
        cmds.push(`${f(Math.max(0.05, 1.7 * s))} w`);
      }
    };
    paintRels(false);

    for (let p of pg.nodes) {
      if (p.node.style.freeform) continue;
      const colors = opts.colorOf(p.node.id);
      // Rotation around the item's centre, as on screen (PDF's y axis points up,
      // so a clockwise turn on screen is a negative angle here).
      const turn = p.node.style.rotation ?? 0;
      if (turn) {
        const t = (-turn * Math.PI) / 180, c = Math.cos(t), sn = Math.sin(t);
        const X = fr.X(p.x + p.w / 2), Y = fr.Y(p.y + p.h / 2);
        cmds.push("q", `${f(c)} ${f(sn)} ${f(-sn)} ${f(c)} ${f(X - X * c + Y * sn)} ${f(Y - X * sn - Y * c)} cm`);
      }
      if (!isBarePicture(p.node)) drawBox(cmds, p, colors?.fill ?? "#ffffff", fr); // a bare picture has no box
      drawImages(cmds, p, fr);
      drawCaptions(cmds, p, colors?.text ?? "#111111", fr);
      // Stretched text (Style.textScaleX/Y): laid out in the unstretched box and
      // scaled about the centre, as Renderer.drawNode paints it. `fr` is linear,
      // so scaling about the mapped centre equals scaling about the world one.
      const tsx = p.node.style.textScaleX ?? 1, tsy = p.node.style.textScaleY ?? 1;
      const stretched = tsx !== 1 || tsy !== 1;
      const outer = p;
      if (stretched) {
        const X = fr.X(p.x + p.w / 2), Y = fr.Y(p.y + p.h / 2);
        cmds.push("q", `${f(tsx)} 0 0 ${f(tsy)} ${f(X - X * tsx)} ${f(Y - Y * tsy)} cm`);
        const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
        p = { ...p, x: cx - p.w / tsx / 2, y: cy - p.h / tsy / 2, w: p.w / tsx, h: p.h / tsy };
      }
      if (p.node.style.titleAt) {
        // A label painted at the top or bottom of its box, as on screen.
        const n = p.node, size = n.style.fontSize ?? 14, bold = (n.style.fontWeight ?? 400) >= 600;
        const lines = n.title.trim() ? wrapPlainLines(n.title, Math.max(20, p.w - OWN_LABEL_PAD * 2), (t) => advance(winAnsiText(t), bold, !!n.style.italic, size)) : [];
        const lh = size * OWN_LABEL_LINE;
        const top = n.style.titleAt === "bottom" ? p.y + p.h - OWN_LABEL_PAD - lines.length * lh : p.y + OWN_LABEL_PAD;
        lines.forEach((l, i) => {
          const w = advance(winAnsiText(l), bold, !!n.style.italic, size);
          const x = n.style.align === "left" ? p.x + OWN_LABEL_PAD : p.x + (p.w - w) / 2;
          plainText(cmds, l, x, top + i * lh + size * 0.8, size, n.style.textColor ?? colors?.text ?? "#111111", fr, bold);
        });
      } else drawTitle(cmds, p, colors?.text ?? "#111111", fr);
      if (stretched) { cmds.push("Q"); p = outer; }
      if (turn) cmds.push("Q");
    }
    paintRels(true);
    // Handwriting over the items on its canvas, as on screen.
    for (const p of pg.nodes) {
      if (!p.node.style.ink) continue;
      const at = inkOrigin(p, p.node, resolveImage);
      for (const stroke of inkStrokes(p.node.style)) {
        const line = inkPolyline(stroke);
        let path = `${f(fr.X(at.x + line[0]))} ${f(fr.Y(at.y + line[1]))} m`;
        for (let i = 2; i < line.length; i += 2) path += ` ${f(fr.X(at.x + line[i]))} ${f(fr.Y(at.y + line[i + 1]))} l`;
        // 1 J and 1 j are round caps and joins, as on the canvas.
        cmds.push("q", ...(stroke.mark ? [opacityCommand("", INK_MARK_ALPHA)] : []), `${rgb(stroke.color ?? theme.text)} RG`, `${f(stroke.width * fr.s)} w`, "1 J 1 j", `${path} S`, "Q");
        ops += 6;
      }
    }

    if (opts.theme) for (const group of sheet.boundaries) {
      const gb=groupGeo.get(group.id);
      if(!gb||group.link) continue; // links are invisible
      // Line weight and dashes are screen pixels on the canvas; on paper they
      // are points, the same at every page scale.
      const width=group.borderWidth??DEFAULT_GROUP_BORDER_WIDTH;
      const color=group.color??theme.textMuted;
      const style=group.lineStyle??"dashed";
      if (style !== "none") {
        const {dash,cap}=groupDash(style,width);
        cmds.push("q",`${rgb(color)} RG`,`${cap==="round"?1:0} J`,`[${dash.map(d=>f(d*PT_PER_UNIT)).join(" ")}] 0 d`);
        if (style === "double") {
          const tPt=Math.max(1,width/3)*PT_PER_UNIT, d=tPt/fr.s;
          cmds.push(`${f(tPt)} w`);
          for (const o of [d,-d]) cmds.push(groupPath(group,{x:gb.box.x-o,y:gb.box.y-o,w:gb.box.w+o*2,h:gb.box.h+o*2},fr),"S");
        } else cmds.push(`${f(width*PT_PER_UNIT)} w`,groupPath(group,gb.box,fr),"S");
        cmds.push("Q");
        ops+=7;
      }
      const text=groupLabel(group);
      if (text) {
        const tw=Math.min(advance(winAnsiText(text),true,false,GROUP_LABEL_FONT)+16,Math.max(40,gb.box.w-GROUP_LABEL_INSET*2));
        const tx=gb.box.x+GROUP_LABEL_INSET, ty=gb.box.y-GROUP_LABEL_H/2;
        cmds.push("q",`${rgb(color)} rg`,roundedPath(tx,ty,tw,GROUP_LABEL_H,5,fr),"f","Q");
        plainText(cmds,text,tx+8,ty+GROUP_LABEL_H/2+GROUP_LABEL_FONT*0.35,GROUP_LABEL_FONT,readableOn(color),fr,true,tw-16);
        ops+=5;
      }
    }
    cmds.push("Q");
    // The sheet number, bottom-centre, outside the clip.
    cmds.push(
      "BT", "0.45 0.45 0.45 rg", `/F1 8 Tf`,
      `1 0 0 1 ${f(paper.w / 2 - 10)} ${f(margin / 2)} Tm`,
      `(${pg.number} / ${pages.length + (withIndex ? 1 : 0)}) Tj`, "ET",
    );
    ops += 3;
    const links: {rect:number[];target:number}[]=[];
    if(phone) {
      cmds.push("BT","/F1 9 Tf","0.2 0.2 0.3 rg",`1 0 0 1 ${f(margin)} ${f(margin/2)} Tm`,`(Overview | R${pg.row+1} C${pg.col+1}) Tj`,"ET");
      links.push({rect:[margin,0,margin+100,margin],target:0});
    }
    const body=cmds.join("\n");
    pageImages.push(new Set(Array.from(body.matchAll(/\/(Im\d+) Do/g),m=>m[1])));navigation.push(links);
    streams.push(zlibSync(latin1(body)));
  }

  /**
   * The optional index sheet: the whole map shrunk to fit, with the band cuts
   * ruled across it and each band's page number in the margin.
   *
   * One filled rectangle per topic and NO text or pictures. That is what keeps
   * it cheap — the operator count that stalls a viewer is dominated by text
   * (three operators a line), so an index of an 8,000-topic map is 8,000
   * operators rather than 95,000. It is also the right drawing: at this size a
   * title would be a smudge, and what the reader needs is the shape of the map
   * and a number to turn to.
   */
  function buildIndexPage(): string {
    const fit = Math.min(usableWpt / worldW, usableHpt / worldH);
    const iOffX = margin + (usableWpt - worldW * fit) / 2;
    const iOffY = margin + (usableHpt - worldH * fit) / 2;
    const X = (x: number): number => iOffX + (x - minX) * fit;
    const Y = (y: number): number => paper.h - iOffY - (y - minY) * fit;
    const cmds: string[] = [];
    if (opts.background) cmds.push(`${rgb(opts.background)} rg`, `0 0 ${f(paper.w)} ${f(paper.h)} re f`);

    for (const p of placed) {
      const fill = opts.colorOf(p.node.id)?.fill ?? "#ffffff";
      cmds.push(
        `${rgb(fill)} rg`,
        `${f(X(p.x))} ${f(Y(p.y + p.h))} ${f(Math.max(0.4, p.w * fit))} ${f(Math.max(0.4, p.h * fit))} re f`,
      );
    }

    cmds.push("0.55 0.55 0.6 RG", "0.4 w", "[2 2] 0 d");
    if(phone) {
      for(const pg of pages) {
        const x=X(pg.left),y=Y(pg.top+pg.height),w=pg.width*fit,h=pg.height*fit;
        cmds.push(`${f(x)} ${f(y)} ${f(w)} ${f(h)} re S`,"BT","/F1 5 Tf","0.15 0.15 0.2 rg",`1 0 0 1 ${f(x+1)} ${f(y+h-5)} Tm`,`(${pg.number}) Tj`,"ET");
        overviewLinks.push({rect:[x,y,x+w,y+h],target:pg.number-1});
      }
    } else {
      for(let band=1;band<pages.length;band++) {
        const wy=minY+band*bandH;
        cmds.push(`${f(X(minX))} ${f(Y(wy))} m ${f(X(maxX))} ${f(Y(wy))} l S`);
      }
      cmds.push("BT", "0.25 0.25 0.3 rg", "/F1 9 Tf");
      for(const pg of pages) cmds.push(`1 0 0 1 ${f(X(minX)-18)} ${f(Y(pg.top+pg.height/2))} Tm`,`(${pg.number}) Tj`);
      cmds.push("ET");
    }
    cmds.push("[] 0 d");
    cmds.push(
      "BT", "0.35 0.35 0.4 rg", "/F1 10 Tf",
      `1 0 0 1 ${f(margin)} ${f(paper.h - margin + 4)} Tm`,
      `(${pdfStr(phone ? `Map overview - tap a numbered area (${pages.length} detail pages)` : `${placed.length} topics on ${pages.length} sheets, read top to bottom`)}) Tj`,
      "ET",
    );
    return cmds.join("\n");
  }

  // -------------------------------------------------------------------------
  // Assemble
  // -------------------------------------------------------------------------

  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let pos = 0;
  const put = (u: Uint8Array): void => { chunks.push(u); pos += u.length; };
  const putStr = (str: string): void => put(latin1(str));
  const obj = (n: number, body: string, data?: Uint8Array): void => {
    offsets[n] = pos;
    putStr(`${n} 0 obj\n${body}\n`);
    if (data) { putStr("stream\n"); put(data); putStr("\nendstream\n"); }
    putStr("endobj\n");
  };

  const ID_CATALOG = 1, ID_PAGES = 2;
  // The four faces come first and at fixed ids, so BASE_FONTS[i] is object
  // 3 + i and the resource dictionary can be written once for every sheet.
  const ID_FIRST_FONT = 3;
  const ID_FIRST_DESC = ID_FIRST_FONT + BASE_FONTS.length;
  let next = ID_FIRST_DESC + BASE_FONTS.length;
  const alphaIds = Array.from(alphaStates, ([value,name])=>({value,name,id:next++}));
  // An asset with transparency costs two objects: the picture and its mask.
  const imgIds: number[] = [];
  const maskIds: number[] = [];
  for (const x of xobjects) {
    imgIds.push(next++);
    maskIds.push(x.smask ? next++ : 0);
  }
  const sheetIds = streams.map(() => ({ page: next++, content: next++ }));
  const objCount = next;

  const fontDict = BASE_FONTS.map((ft, i) => `/${ft.name} ${ID_FIRST_FONT + i} 0 R`).join(" ");
  const alphaDict = alphaIds.map(a=>`/${a.name} ${a.id} 0 R`).join(" ");
  const xobjDict = (page:number) => xobjects.flatMap((x,i)=>pageImages[page].has(x.name) ? [`/${x.name} ${imgIds[i]} 0 R`] : []).join(" ");

  putStr("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
  obj(ID_CATALOG, `<< /Type /Catalog /Pages ${ID_PAGES} 0 R >>`);
  obj(
    ID_PAGES,
    `<< /Type /Pages /Kids [${sheetIds.map((p) => `${p.page} 0 R`).join(" ")}] /Count ${sheetIds.length} >>`,
  );
  BASE_FONTS.forEach((ft, i) => {
    obj(
      ID_FIRST_FONT + i,
      `<< /Type /Font /Subtype /Type1 /BaseFont /${ft.base} /Encoding /WinAnsiEncoding ` +
        `/FirstChar ${FIRST_CHAR} /LastChar ${LAST_CHAR} ` +
        `/Widths [${widths[i].join(" ")}] /FontDescriptor ${ID_FIRST_DESC + i} 0 R >>`,
    );
    obj(ID_FIRST_DESC + i, fontDescriptor(ft.base, ft.bold, ft.italic));
  });
  for (const a of alphaIds) obj(a.id,`<< /Type /ExtGState /ca ${a.value} /CA ${a.value} >>`);
  xobjects.forEach((x, i) => {
    if (x.smask) {
      obj(
        maskIds[i],
        `<< /Type /XObject /Subtype /Image /Width ${x.w} /Height ${x.h} ` +
          `/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode ` +
          `/Length ${x.smask.length} >>`,
        x.smask,
      );
    }
    obj(
      imgIds[i],
      `<< /Type /XObject /Subtype /Image /Width ${x.w} /Height ${x.h} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /${x.filter} ` +
        (x.smask ? `/SMask ${maskIds[i]} 0 R ` : "") +
        `/Length ${x.body.length} >>`,
      x.body,
    );
  });
  streams.forEach((stream, i) => {
    obj(
      sheetIds[i].page,
      `<< /Type /Page /Parent ${ID_PAGES} 0 R /MediaBox [0 0 ${f(paper.w)} ${f(paper.h)}] ` +
        `/Resources << /ExtGState << ${alphaDict} >> /Font << ${fontDict} >> /XObject << ${xobjDict(i)} >> >> ` +
        `/Contents ${sheetIds[i].content} 0 R /Annots [${navigation[i].map(link=>`<< /Type /Annot /Subtype /Link /Rect [${link.rect.map(f).join(" ")}] /Border [0 0 0] /Dest [${sheetIds[link.target].page} 0 R /Fit] >>`).join(" ")}] >>`,
    );
    obj(sheetIds[i].content, `<< /Length ${stream.length} /Filter /FlateDecode >>`, stream);
  });

  const xrefAt = pos;
  let xref = `xref\n0 ${objCount}\n0000000000 65535 f \n`;
  for (let i = 1; i < objCount; i++) xref += `${String(offsets[i] ?? 0).padStart(10, "0")} 00000 n \n`;
  putStr(xref);
  putStr(`trailer\n<< /Size ${objCount} /Root ${ID_CATALOG} 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);

  const blob = new Blob(chunks as BlobPart[], { type: "application/pdf" });

  // Read every stream back. The container passed every structural check while
  // its content stream was raw deflate instead of zlib, and the file rendered
  // blank: valid xref, correct offsets, right MediaBox, nothing visible. Only
  // decompressing what was just written catches that — and with pages there is
  // a second failure it catches, a sheet that decodes but draws nothing.
  let selfCheck: { ok: boolean; detail: string };
  try {
    let drawn = 0;
    let blank = 0;
    for (const stream of streams) {
      const back = new TextDecoder("latin1").decode(unzlibSync(stream));
      const here = (back.match(/(?:^| )(re f|c S|l S|Tj|Do|c f|l f)$/gm) ?? []).length;
      if (here === 0) blank++;
      drawn += here;
    }
    selfCheck =
      blank === 0 && drawn > 0
        ? { ok: true, detail: `${streams.length} sheets decompress; ${drawn.toLocaleString()} drawing operators` }
        : { ok: false, detail: `${blank} of ${streams.length} sheets decode but draw nothing` };
  } catch (e) {
    selfCheck = { ok: false, detail: `a content stream does not decompress: ${String(e)} — that sheet will be blank` };
  }

  const streamBytes = streams.reduce((sum, s2) => sum + s2.length, 0);
  const minFontPt = Math.min(...fontSizes, Infinity);
  const report = buildReport({
    format: "pdf",
    sheet,
    ms: performance.now() - t0,
    bytes: blob.size,
    emitted: {
      nodes: placed.length,
      images,
      relationships: sheet.relationships.filter((r) => (byId.has(r.fromId) || groupGeo.has(r.fromId)) && (byId.has(r.toId) || groupGeo.has(r.toId))).length,
      boundaries: opts.theme ? sheet.boundaries.filter(g=>!g.link&&g.memberIds.some(id=>byId.has(id))).length : 0,
      summaries: 0,
    },
    // Declared, not detected: an exporter cannot notice what it never thought
    // of, so it lists what it covers and the gap is computed against the
    // document. Everything absent here is a known omission — see the header.
    honoured: [
      "fill", "textColor", "fontSize", "fontWeight", "italic", "underline",
      "strikethrough", "cornerRadius", "image", "imageWidth", "align", "width",
      "height", "stroke", "borderWidth", "borderStyle", "textScaleX", "textScaleY",
      ...(placed.some(p=>p.node.style.shape==="custom") ? [] : ["shape" as const]),
    ],
    units: {
      operators: ops,
      phoneLayout: phone ? 1 : 0,
      codeTopicsUnsupported: placed.filter(p=>!!p.node.style.code).length,
      customArtworkUnsupported: placed.filter(p=>p.node.style.shape==="custom").length,
      streamBytes,
      imageBytes: xobjects.reduce((sum, x) => sum + x.body.length + (x.smask?.length ?? 0), 0),
      pages: streams.length,
      mapPages: pages.length,
      pageW: Math.round(paper.w),
      pageH: Math.round(paper.h),
      // The fitted scale, and how much of true size that is. A map wider than
      // the sheet buys its full width with everything getting smaller, and this
      // is the number that says by how much.
      ptPerUnit: Math.round(s * 1e4) / 1e4,
      percentOfTrueSize: Math.round((s / PT_PER_UNIT) * 100),
      splitAcrossSheets: split,
      imagesMissing,
      // How the pictures got in: passed through as JPEG, or decoded and
      // deflated. `imagesMasked` is the ones carrying transparency.
      imagesDeflated,
      imagesMasked,
      // Characters with no WinAnsi glyph and no accent to strip, so they are
      // "?" in the file. Non-zero means this map needs an embedded font.
      unmappableChars: unmappable,
      minFontPt: Math.round(minFontPt * 1000) / 1000,
    },
    // The scale is derived from the page width, so on a wide map this CAN fall
    // to something unreadable — the check is what tells the caller to reach for
    // a bigger sheet, and it is fed the real size with nothing optimistic in it.
    minEffectiveFontPt: Number.isFinite(minFontPt) ? minFontPt : undefined,
    selfCheck,
  });
  void publishReport(report);

  return {
    blob,
    nodes: placed.length,
    images,
    ops,
    bytes: blob.size,
    pages: streams.length,
    mapPages: pages.length,
    scale: s,
    split,
    pageW: paper.w,
    pageH: paper.h,
    ms: Math.round(performance.now() - t0),
    report,
  };
}

/** A single blank sheet, for a map with nothing on it. */
function emptyPdf(paper: { w: number; h: number }): Uint8Array {
  const body =
    "%PDF-1.7\n" +
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n" +
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${paper.w} ${paper.h}] >>\nendobj\n` +
    "trailer\n<< /Size 4 /Root 1 0 R >>\n%%EOF\n";
  return latin1(body);
}
