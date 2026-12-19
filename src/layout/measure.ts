/**
 * Topic measurement — the single source of truth for extents.
 *
 * Observable layout behavior (see docs/ARCHITECTURE.md, "Layout behavior"):
 * every topic has an extent computed from text width/height, padding, shape
 * and border; a two-line title makes the topic taller; that size change
 * ripples through the subtree and the whole branch.
 *
 * Titles are rich text: a sequence of TextRuns where each run may carry its
 * own bold/italic/color. Wrapping and extent computation walk the runs so a
 * bold run really is wider, and the box always contains the styled text.
 *
 * Layout and rendering AGREE on sizes — both use `measureTopic` with the
 * same `TextMeasurer`:
 *  - the renderer injects a canvas-backed measurer (real `measureText`);
 *  - pure layout code and tests default to a deterministic heuristic.
 */
import { MASONRY_BLEED, MASONRY_COL_W, MASONRY_COLS, MASONRY_EMPTY_H, masonryLayout } from "./masonry";
import type { ImageSlot, MindNode, Sheet, Style, TextRun } from "../core/types";
import { nodeRuns } from "../core/text";
import { isBarePicture } from "../core/freeform";

// ---------------------------------------------------------------------------
// Text measurer
// ---------------------------------------------------------------------------

export interface TextMetricsInput {
  fontSize: number;
  fontFamily?: string;
  fontWeight?: number;
  italic?: boolean;
}

export interface TextMeasurer {
  measure(text: string, style: TextMetricsInput): { width: number };
  /**
   * Font ascent/descent around the baseline, in px. Needed to build line boxes
   * the way CSS does (see `wrapRunLines`); when absent the caller falls back to
   * a 0.8/0.2 split, which reproduces the old fontSize × LINE_HEIGHT_FACTOR
   * behavior exactly.
   */
  metrics?(style: TextMetricsInput): { ascent: number; descent: number };
}

/** Deterministic fallback (no DOM): ~0.55 × fontSize per char. */
export const HEURISTIC_MEASURER: TextMeasurer = {
  measure: (t, s) => ({ width: t.length * (s.fontSize * 0.55) }),
  metrics: (s) => ({ ascent: s.fontSize * 0.8, descent: s.fontSize * 0.2 }),
};

let sharedCanvasMeasurer: TextMeasurer | null = null;
let sharedMeasureCaches: { widths: Map<string, number>; metrics: Map<string, { ascent: number; descent: number }> } | null = null;

/**
 * Forget every measured width and topic size. Called once the app font has
 * loaded: anything measured before then was measured with the fallback face
 * but cached under the real font's name.
 */
export function resetTextMeasureCaches(): void {
  sharedMeasureCaches?.widths.clear();
  sharedMeasureCaches?.metrics.clear();
  if (sharedCanvasMeasurer) {
    extentCaches.delete(sharedCanvasMeasurer);
    nodeExtents.delete(sharedCanvasMeasurer);
  }
}

/** Canvas-backed measurer (real text metrics). Falls back to heuristic in Node. */
export function createCanvasTextMeasurer(): TextMeasurer {
  if (typeof document === "undefined") return HEURISTIC_MEASURER;
  if (sharedCanvasMeasurer) return sharedCanvasMeasurer;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) return HEURISTIC_MEASURER;
  const cache = new Map<string, number>();
  const metricsCache = new Map<string, { ascent: number; descent: number }>();
  sharedMeasureCaches = { widths: cache, metrics: metricsCache };
  const fontOf = (s: TextMetricsInput): string =>
    `${s.italic ? "italic " : ""}${s.fontWeight ?? 400} ${s.fontSize}px ${s.fontFamily ?? FONT_STACK}`;
  sharedCanvasMeasurer = {
    measure(text, s) {
      const key = `${s.fontWeight ?? 400}|${s.italic ? 1 : 0}|${s.fontSize}|${s.fontFamily ?? "system-ui"}|${text}`;
      const hit = cache.get(key);
      if (hit !== undefined) return { width: hit };
      ctx.font = fontOf(s);
      const width = ctx.measureText(text).width;
      // 200k, not 20k: one width per distinct line, and a 20k cap cleared itself
      // several times per layout of a 20k+ topic map (each entry is one number).
      if (cache.size > 200_000) cache.clear();
      cache.set(key, width);
      return { width };
    },
    metrics(s) {
      const font = fontOf(s);
      const hit = metricsCache.get(font);
      if (hit) return hit;
      ctx.font = font;
      const m = ctx.measureText("M");
      const ascent = m.fontBoundingBoxAscent > 0 ? m.fontBoundingBoxAscent : s.fontSize * 0.8;
      const descent = m.fontBoundingBoxDescent > 0 ? m.fontBoundingBoxDescent : s.fontSize * 0.2;
      const out = { ascent, descent };
      metricsCache.set(font, out);
      return out;
    },
  };
  return sharedCanvasMeasurer;
}

// ---------------------------------------------------------------------------
// Wrapping (shared by layout and renderer so line counts always agree)
// ---------------------------------------------------------------------------

export const TEXT_INSET = 6; // horizontal inset inside the topic box (both sides)
export const LINE_HEIGHT_FACTOR = 1.25;
/**
 * The one font stack for topic text. Must stay identical to `--font` in
 * styles.css: the canvas measured/drew with "system-ui, -apple-system,
 * sans-serif" while the overlay inherited `--font`, so on any machine where
 * those resolve differently the editor and the node used different faces —
 * different metrics, different wrap, for no visible reason.
 */
export const FONT_STACK = '"Xmind", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
/**
 * Monospace stack for code topics (T22). A code topic is never edited, so
 * there is no CSS counterpart to keep in sync — the measure and the renderer
 * are the only two readers, and both take it from here (I9).
 */
export const CODE_FONT_STACK = 'ui-monospace, "Cascadia Code", Consolas, "Liberation Mono", Menlo, monospace';
/** Height of the window-chrome strip on top of a code topic (T22). Shared with
 *  the renderer (I9): the measure must reserve exactly what the painter draws. */
export const CODE_TITLEBAR_H = 22;
/** Ceiling for a code topic's width (T22). Code never re-wraps, so one long
 *  line must not be able to mint a 20,000px box; the cap is far above any
 *  real line, unlike MAX_TOPIC_W which a code block is allowed to exceed. */
export const MAX_CODE_W = 720;
/**
 * Block gap shared by BOTH renderers (single source of truth): every block
 * boundary (paragraph end, list item end) advances by this fraction of the
 * line height. The Lexical overlay mirrors it via --rnode-block-gap
 * (calc(BLOCK_GAP_FACTOR * LINE_HEIGHT_FACTOR em)) so the editor and the
 * canvas keep the same vertical rhythm.
 */
export const BLOCK_GAP_FACTOR = 0.6;
export const MIN_TOPIC_W = 84;
/**
 * How far a topic's fixed floors (MIN_TOPIC_W, the 28 px minimum height, the
 * strut) shrink with its text: 1 from 14 px up, proportional below. Text
 * scaled down (free transform, or a small font) then gets a box to match
 * instead of a fixed 84 x 28 card around tiny letters.
 */
export function minSizeScale(fontSize: number): number {
  return Math.max(0.05, Math.min(1, fontSize / 14));
}
/** The narrowest a normal topic gets at this style's font size. */
export function minTopicWidth(style: { fontSize?: number }): number {
  return Math.round(MIN_TOPIC_W * minSizeScale(style.fontSize ?? 14));
}
/** The floor for a fixed-size diagram shape inside a freeform canvas. */
export const FREEFORM_MIN_W = 16;
export const MAX_TOPIC_W = 280;
/** Default display width of a node image in world units (Xmind-style cap). */
export const MAX_IMAGE_W = 240;
/** Vertical gap between a node's image and its text, in world units. */
export const IMAGE_GAP = 6;

/**
 * Gallery topics (T25). Shared by the measure, the canvas renderer, the SVG
 * and the PDF export (I9) — four readers, so a hand-copied number here is the
 * classic way an exported tier list stops matching the one on screen.
 */
/**
 * Cell width when `Style.gallery.cellW` says nothing — a small PREVIEW, not a
 * thumbnail: a face has to be recognisable at a normal zoom or the grid is a
 * row of coloured squares.
 */
export const GALLERY_CELL_W = 96;
/** Cell width ÷ height when `Style.gallery.aspect` says nothing: square. */
export const GALLERY_ASPECT = 1;
/** Gap between cells, horizontally and vertically. */
export const GALLERY_GAP = 4;
/**
 * Font size of a cell caption. Fixed: a caption is chrome, not node text.
 *
 * 11 rather than the 9 this started at, because a caption now carries the
 * picture's WHOLE file name (`captionFromFileName` in the store). A two-word
 * label is recognised at a glance at any size; a file name is read character
 * by character — "-v2" against "-v3" — and 9px lost that at a normal zoom.
 * Raising it re-lays-out every gallery in every existing document the next
 * time it is opened. That is the shared constant doing its job (I9): the
 * canvas, the SVG export and the PDF export all move together.
 */
export const GALLERY_CAPTION_SIZE = 11;
/** Gap between the bottom of a cell's picture and its caption's line box. */
export const GALLERY_CAPTION_GAP = 2;
/**
 * Lines reserved under EVERY picture — always this many, never "as many as
 * this caption needs".
 *
 * Every cell of a grid is the same height by construction, so the band is one
 * decision for the whole gallery: sizing it per cell would ripple into
 * `gridCells` and stop the rows lining up, which is the entire point of the
 * grid. A flat count also keeps caption TEXT out of `extentKey` — the measure
 * only ever asks whether ANY caption exists, so typing a longer one never
 * re-measures the sheet.
 */
export const GALLERY_CAPTION_LINES = 2;
/** Pitch of one caption line. Shared so the three painters put the second
 *  line in the same place, and so the band's height and the baselines drawn
 *  inside it can never be derived from two different numbers. */
export const GALLERY_CAPTION_LINE_H = Math.round(GALLERY_CAPTION_SIZE * LINE_HEIGHT_FACTOR);
/** Default columns when `Style.gallery.cols` says nothing: five per row, then
 *  wrap. A fixed default is the point — the column count is a property of the
 *  node, not of the width it happens to be drawn at (see `galleryExtent`). */
export const GALLERY_COLS = 5;

/**
 * Chart topics (`Style.gallery.chart`): the board a new chart starts as —
 * CHART_COLS × CHART_ROWS empty slots — and its spacing. Larger cells and a
 * wider gap than a gallery: a chart is a poster of covers, read from across
 * the map, not a strip of thumbnails.
 */
export const CHART_CELL_W = 120;
export const CHART_COLS = 3;
export const CHART_ROWS = 2;
export const CHART_GAP = 10;
/** Opacity of a chart slot's frame, painted in the theme's muted text colour
 *  so it reads as a dark square on a dark map and a grey one on a light map.
 *  Shared by the canvas, the SVG and the PDF (I9). */
export const CHART_SLOT_ALPHA = 0.22;
/** Space between a chart slot and its open note (`Style.chartNote`), which
 *  the layout places this far right of the slot, level with its top. */
export const CHART_NOTE_GAP = 8;
/** Side of the folded corner that marks a chart slot holding a note. */
export const CHART_NOTE_MARK = 14;
/** Most rows or columns a chart may grow to — a guard, not a design size. */
export const CHART_MAX_SIDE = 30;

/**
 * Width of the bullet column, in em of the list item's font size. Shared with
 * the overlay as `--rnode-bullet-w`: the canvas indents the text by exactly
 * this and the CSS hangs the item by exactly this, so a wrapped list item
 * lines up identically on both sides.
 *
 * Measuring the glyph string ("•  ") instead — what this used to do — could
 * never match the browser, because with `list-style` the marker width is
 * UA-defined and no CSS length can be derived from it.
 */
export const BULLET_WIDTH_EM = 1.2;

/** Arrowhead length for relationships, in world units at scale 1 (I9: the
 *  canvas and the SVG export must draw the same head or the two diverge). */
export const ARROW_LEN = 9;
/** Half the arrowhead's spread, in radians. */
export const ARROW_HALF_ANGLE = 0.42;

/**
 * Group boundary geometry, in world units (I9: the layout reserves exactly the
 * room the renderer draws into — two copies are how a box ends up overlapping
 * the neighbour the layout thought it had cleared).
 *
 * GROUP_PAD is the space between the enclosed branches and the line. The
 * title tab is GROUP_LABEL_H tall and straddles the top edge, so a titled
 * group needs GROUP_LABEL_H / 2 more room above it.
 */
export const GROUP_PAD = 16;
export const GROUP_LABEL_H = 20;
export const GROUP_LABEL_FONT = 12;
/** Horizontal offset of the tab from the box's left edge. */
export const GROUP_LABEL_INSET = 14;

/** A cubic Bézier, in world units. */
export interface Bezier3 {
  p0: { x: number; y: number };
  p1: { x: number; y: number };
  p2: { x: number; y: number };
  p3: { x: number; y: number };
}

/** Point on a cubic Bézier at parameter t (0..1). */
export function bezierPoint(b: Bezier3, t: number): { x: number; y: number } {
  const mt = 1 - t;
  const a = mt * mt * mt;
  const bb = 3 * mt * mt * t;
  const c = 3 * mt * t * t;
  const d = t * t * t;
  return {
    x: a * b.p0.x + bb * b.p1.x + c * b.p2.x + d * b.p3.x,
    y: a * b.p0.y + bb * b.p1.y + c * b.p2.y + d * b.p3.y,
  };
}

/**
 * The sub-curve of [t0, t1] as its own cubic Bézier (de Casteljau). Used to
 * truncate a relationship curve exactly at the node borders, so the drawn
 * line meets the arrowhead instead of running under it toward the centre.
 * The tangents of the slice at its ends are the exact tangents of the
 * original curve at t0 and t1.
 */
export function bezierSlice(b: Bezier3, t0: number, t1: number): Bezier3 {
  const lerp = (a: { x: number; y: number }, c: { x: number; y: number }, t: number) => ({
    x: a.x + (c.x - a.x) * t,
    y: a.y + (c.y - a.y) * t,
  });
  // Subdivide at t0, keep the right part [t0, 1].
  const q1 = lerp(b.p0, b.p1, t0);
  const q2 = lerp(b.p1, b.p2, t0);
  const q3 = lerp(b.p2, b.p3, t0);
  const q4 = lerp(q1, q2, t0);
  const q5 = lerp(q2, q3, t0);
  const right: Bezier3 = { p0: lerp(q4, q5, t0), p1: q5, p2: q3, p3: b.p3 };
  // Subdivide the right part at u = (t1 - t0) / (1 - t0). The left part of
  // that subdivision is the slice: [R0, e1, f1, g] — using the second-level
  // point f2 (r5) as p2 was the classic mistake and bent the slice's end
  // tangent in the wrong direction.
  const u = (t1 - t0) / (1 - t0);
  const r1 = lerp(right.p0, right.p1, u); // e1
  const r2 = lerp(right.p1, right.p2, u); // e2
  const r3 = lerp(right.p2, right.p3, u); // e3
  const r4 = lerp(r1, r2, u); // f1
  const r6 = lerp(r4, lerp(r2, r3, u), u); // g = P(t1)
  return { p0: right.p0, p1: r1, p2: r4, p3: r6 };
}

/**
 * The parameter t where the curve crosses an axis-aligned rectangle. The
 * relationship curve is monotonic in both axes (control points stay within
 * the endpoints' span), so there is exactly one crossing. `enter` finds the
 * FIRST point inside the rect (the curve ends at the target centre, which is
 * inside); `exit` finds the FIRST point outside (the curve starts at the
 * source centre, which is inside). Degenerate overlaps (two boxes that
 * already touch) clamp to 0 / 1.
 */
function rectCrossing(b: Bezier3, x: number, y: number, w: number, h: number, exit: boolean): number {
  const inside = (t: number): boolean => {
    const p = bezierPoint(b, t);
    return p.x >= x && p.x <= x + w && p.y >= y && p.y <= y + h;
  };
  const lo0 = inside(0);
  const hi1 = inside(1);
  // The search assumes the polarity flips once; if it already did not, the
  // crossing is at the degenerate end.
  if (lo0 === hi1) return exit ? 1 : 0;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    // Same polarity as the start: the boundary is ahead; flipped: behind.
    if (inside(mid) === lo0) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** First t where the curve (starting outside, ending inside) enters the rect. */
export function bezierEnterRect(b: Bezier3, x: number, y: number, w: number, h: number): number {
  return rectCrossing(b, x, y, w, h, false);
}

/**
 * Where the segment from one box's centre to another's crosses the FIRST box's
 * border (T24's straight relationships).
 *
 * Lives here beside the bezier trimmers for the reason §2/I9 gives: the
 * renderer and the SVG export both truncate a link at the node border, and two
 * copies of that arithmetic drift — visibly, at the arrowheads. Returns the
 * point on the border; the caller decides which end it is trimming by passing
 * the boxes in the right order.
 */
export function segmentExitRect(
  from: { x: number; y: number; w: number; h: number },
  to: { x: number; y: number; w: number; h: number },
): { x: number; y: number } {
  const cx = from.x + from.w / 2;
  const cy = from.y + from.h / 2;
  const dx = to.x + to.w / 2 - cx;
  const dy = to.y + to.h / 2 - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  // Scale the direction until it touches the nearer of the two half-extents:
  // the border hit is whichever axis runs out first.
  const halfW = from.w / 2;
  const halfH = from.h / 2;
  const tx = dx === 0 ? Infinity : halfW / Math.abs(dx);
  const ty = dy === 0 ? Infinity : halfH / Math.abs(dy);
  const t = Math.min(tx, ty);
  return { x: cx + dx * t, y: cy + dy * t };
}

/** First t where the curve (starting inside, ending outside) leaves the rect. */
export function bezierExitRect(b: Bezier3, x: number, y: number, w: number, h: number): number {
  return rectCrossing(b, x, y, w, h, true);
}

const BULLET_CHARS = ["•", "◦", "▪"];

/** Bullet marker for a list item at `depth` (1 = top level). */
export function bulletChar(depth: number): string {
  return BULLET_CHARS[Math.min(BULLET_CHARS.length - 1, Math.max(0, depth - 1))];
}

/** One wrapped line of rich text: segments reference their source run. */
export interface TextRunLine {
  segments: { text: string; run: TextRun }[];
  /** Visible width — trailing whitespace excluded, as CSS does when centering. */
  width: number;
  /** Line height in px — the CSS line box over every inline box on the line. */
  height?: number;
  /** Distance from the line's top to its baseline (CSS half-leading applied). */
  baseline?: number;
  /** x where the TEXT starts (list items: depth × bullet width, every line). */
  indent?: number;
  /** Extra vertical gap before this line (paragraph boundary). */
  gapBefore?: boolean;
  /**
   * The gap in px. Derived from the block's STRUT, never from this line's
   * height: the overlay applies `margin-top: calc(0.6 * 1.25em)` on the block
   * element, whose em is the topic's font size — a heading's size lives on an
   * inner span and does not enlarge its own block gap. Sizing the gap from the
   * line height made a heading after a paragraph sit 9px too low.
   */
  gapPx?: number;
  /** First line of a list item: which marker to draw and where. */
  bullet?: { char: string; x: number; run: TextRun };
}

function runMetrics(run: TextRun, style: Style): TextMetricsInput {
  return {
    fontSize: run.fontSize ?? style.fontSize ?? 14,
    fontFamily: style.fontFamily,
    fontWeight: run.bold ? 700 : style.fontWeight,
    italic: (run.italic ?? false) || (style.italic ?? false),
  };
}

/**
 * Wrap rich text across runs at `maxW`, breaking only on whitespace.
 * A word may span runs (bold "he" + plain "llo" stays one token) so emphasis
 * never splits mid-word. Trailing whitespace is collapsed at line breaks.
 *
 * Block semantics:
 *  - a run with `paraGap` marks a paragraph boundary: its paragraph gets an
 *    extra vertical gap (gapBefore on the first line);
 *  - a run with `listIndent` starts a bullet item: the paragraph's first line
 *    carries the bullet glyph, continuation lines hang-indent under it;
 *  - each line's height is the tallest run on that line (per-run fontSize).
 */
export function wrapRunLines(runs: TextRun[], maxW: number, measurer: TextMeasurer, style: Style): TextRunLine[] {
  const widthOf = (text: string, run: TextRun): number => measurer.measure(text, runMetrics(run, style)).width;
  /**
   * The CSS strut: every line box is at least as tall as the block's own font
   * size, even when every inline box on it is smaller. Without this a run of
   * 10px text inside a 14px topic produced a 12.5px line on the canvas and a
   * 17.5px line in the editor.
   */
  const strut = style.fontSize ?? 14;
  /** `margin-top: calc(BLOCK_GAP_FACTOR * LINE_HEIGHT_FACTOR em)` on the block. */
  const blockGapPx = strut * LINE_HEIGHT_FACTOR * BLOCK_GAP_FACTOR;

  /**
   * One inline box's extent above and below the baseline, CSS-style: the
   * leading (line-height − content height) is split in half around the font's
   * content area. A line box is then max(above) + max(below) over EVERY inline
   * box on the line, the strut included — not `tallest font-size × 1.25`,
   * which put a 26px heading 1px off from the browser on every line.
   */
  const boxOf = (m: TextMetricsInput): { above: number; below: number } => {
    const met = measurer.metrics ? measurer.metrics(m) : { ascent: m.fontSize * 0.8, descent: m.fontSize * 0.2 };
    const half = (m.fontSize * LINE_HEIGHT_FACTOR - (met.ascent + met.descent)) / 2;
    return { above: met.ascent + half, below: met.descent + half };
  };
  const strutBox = boxOf({ fontSize: strut, fontFamily: style.fontFamily, fontWeight: style.fontWeight, italic: style.italic });

  // 1) Split the run stream into paragraphs (each paragraph is a segment list
  //    that may span multiple runs — emphasis survives a break). A paragraph
  //    ends at a literal \n, and ALSO at a run that opens a new block.
  interface Seg {
    text: string;
    run: TextRun;
    paraGap: boolean;
  }
  const paragraphs: Seg[][] = [[]];
  const openParagraph = (): void => {
    if (paragraphs[paragraphs.length - 1].length > 0) paragraphs.push([]);
  };
  for (const run of runs) {
    const parts = run.text.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) paragraphs.push([]);
      // A paraGap/listIndent run starts a new block even WITHOUT a newline:
      // editorStateToRuns marks a root-child boundary with paraGap alone, so
      // without this two typed paragraphs ran together on one canvas line
      // while the editor showed them as two separate <p>.
      else if (run.paraGap || run.listIndent !== undefined) openParagraph();
      if (parts[i].length > 0) {
        // only the first segment of the run carries the paragraph-gap flag
        paragraphs[paragraphs.length - 1].push({ text: parts[i], run, paraGap: i === 0 && !!run.paraGap });
      }
    }
  }

  /** Longest prefix of `text` that fits `budget` (at least one character). */
  const fitPrefix = (text: string, run: TextRun, budget: number): number => {
    let lo = 1;
    let hi = text.length;
    let best = 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (widthOf(text.slice(0, mid), run) <= budget) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  };

  const out: TextRunLine[] = [];
  let emittedBlocks = 0;
  // Blank paragraphs are only real blank lines when content follows them; the
  // trailing ones are just the newlines that close the last block. Tolerating
  // any number of them keeps documents written by older builds (which could
  // accumulate "\n\n") rendering the same as the editor shows them.
  let lastContentIdx = -1;
  for (let i = 0; i < paragraphs.length; i++) if (paragraphs[i].length > 0) lastContentIdx = i;
  for (let pi = 0; pi < paragraphs.length; pi++) {
    const para = paragraphs[pi];
    // Bullet metadata for this paragraph (first listIndent run wins).
    let bulletRun: TextRun | null = null;
    for (const seg of para) if (seg.run.listIndent) { bulletRun = seg.run; break; }
    const depth = bulletRun?.listIndent ?? 0;
    // Text column of a list item: depth × bullet width on EVERY line (the
    // marker sits in the column to its left). Mirrors the CSS padding-left +
    // negative text-indent on .topic-rich-editable li.
    const bulletW = BULLET_WIDTH_EM * (bulletRun?.fontSize ?? strut);
    const textIndent = depth * bulletW;
    const budget = Math.max(1, maxW - textIndent);
    // Block boundary → fixed gap. A paragraph flagged paraGap OR a list item
    // (bulletRun) starts a new block; the very first block of the topic has
    // no leading gap. The overlay applies the same rule with --rnode-block-gap.
    const gapBefore = (para.length === 0 ? false : para[0].paraGap || !!bulletRun) && emittedBlocks > 0;

    // 2) Tokenize the paragraph into whitespace-separated fragments (whitespace
    //    kept). A word may span runs (bold "he" + plain "llo" stays one token)
    //    so emphasis never splits mid-word.
    const tokens: { text: string; run: TextRun }[] = [];
    for (const seg of para) {
      for (const part of seg.text.split(/(\s+)/)) {
        if (part.length > 0) tokens.push({ text: part, run: seg.run });
      }
    }

    const startOutLen = out.length;
    let line: { text: string; run: TextRun }[] = [];
    let lineWidth = 0; // includes trailing whitespace
    let visibleWidth = 0; // excludes it — this is what CSS centers
    let firstLine = true; // the marker lives on the first line only
    let lineAbove = strutBox.above;
    let lineBelow = strutBox.below;
    const grow = (run: TextRun): void => {
      const bx = boxOf(runMetrics(run, style));
      lineAbove = Math.max(lineAbove, bx.above);
      lineBelow = Math.max(lineBelow, bx.below);
    };
    const push = (): void => {
      if (line.length === 0) return;
      // Trailing whitespace hangs past the line end in CSS: it must not count
      // towards the width, or every centered wrapped line sits half a space
      // off and the measured box is a couple of px too wide.
      while (line.length > 0 && /^\s+$/.test(line[line.length - 1].text)) line.pop();
      out.push({
        segments: line,
        width: visibleWidth,
        height: lineAbove + lineBelow,
        baseline: lineAbove,
        indent: textIndent,
        gapBefore: gapBefore && firstLine,
        gapPx: gapBefore && firstLine ? blockGapPx : undefined,
        bullet: bulletRun && firstLine ? { char: bulletChar(depth), x: Math.max(0, textIndent - bulletW), run: bulletRun } : undefined,
      });
      line = [];
      lineWidth = 0;
      visibleWidth = 0;
      lineAbove = strutBox.above;
      lineBelow = strutBox.below;
      firstLine = false;
    };

    for (let ti = 0; ti < tokens.length; ti++) {
      const tok = tokens[ti];
      // A word split across runs (bold "he" + plain "llo") is several tokens
      // but ONE word to the browser: it moves to the next line whole. At the
      // word's first piece, measure all its pieces together, and if the word
      // fits a line on its own but not the rest of this one, break BEFORE it
      // — without this the tail piece alone wrapped, mid-word. A word wider
      // than the whole column still breaks inside, below, as break-word does.
      if (!/^\s+$/.test(tok.text) && line.length > 0 && (ti === 0 || /^\s+$/.test(tokens[ti - 1].text))) {
        let wordW = 0;
        let pieces = 0;
        for (let k = ti; k < tokens.length && !/^\s+$/.test(tokens[k].text); k++) {
          wordW += widthOf(tokens[k].text, tokens[k].run);
          pieces++;
        }
        if (pieces > 1 && lineWidth + wordW > budget && wordW <= budget) push();
      }
      if (/^\s+$/.test(tok.text)) {
        if (line.length > 0) {
          line.push(tok);
          lineWidth += widthOf(tok.text, tok.run);
        }
        continue; // leading/collapsed whitespace skipped
      }
      let rest = tok.text;
      // A token longer than the whole column must break mid-word, exactly as
      // `overflow-wrap: break-word` does in the overlay. Without this the
      // canvas drew past its bitmap (clipping the tail) while the editor let
      // it overflow the box.
      for (;;) {
        const w = widthOf(rest, tok.run);
        if (lineWidth + w <= budget || (line.length === 0 && w <= budget)) {
          line.push({ text: rest, run: tok.run });
          lineWidth += w;
          visibleWidth = lineWidth;
          grow(tok.run);
          break;
        }
        if (line.length > 0) {
          push();
          continue; // retry the whole token on a fresh line
        }
        const k = fitPrefix(rest, tok.run, budget);
        if (k >= rest.length) {
          line.push({ text: rest, run: tok.run });
          lineWidth += w;
          visibleWidth = lineWidth;
          grow(tok.run);
          break;
        }
        const head = rest.slice(0, k);
        line.push({ text: head, run: tok.run });
        lineWidth += widthOf(head, tok.run);
        visibleWidth = lineWidth;
        grow(tok.run);
        push();
        rest = rest.slice(k);
      }
    }
    push();
    if (out.length > startOutLen) {
      emittedBlocks++;
    } else if (pi < lastContentIdx) {
      // An empty paragraph is a real, visible blank line in the editor (the
      // canvas used to swallow it). A trailing empty paragraph is just the
      // newline that closes the last block, so it is not emitted.
      out.push({ segments: [], width: 0, height: strutBox.above + strutBox.below, baseline: strutBox.above, indent: textIndent, gapBefore, gapPx: gapBefore ? blockGapPx : undefined });
      emittedBlocks++;
    }
  }
  if (out.length === 0) out.push({ segments: [], width: 0, height: strutBox.above + strutBox.below, baseline: strutBox.above });
  return out;
}

/**
 * String-based wrapping (legacy consumers). Runs collapse to plain text and
 * measure with the base style.
 */
export function wrapLines(text: string, maxW: number, measurer: TextMeasurer, style: Style): string[] {
  return wrapRunLines([{ text }], maxW, measurer, style).map((l) => l.segments.map((s) => s.text).join("").trimEnd());
}

// ---------------------------------------------------------------------------
// Extent
// ---------------------------------------------------------------------------

export interface Extent {
  w: number;
  h: number;
}

/**
 * Resolve an attachment id to the ORIGINAL image's pixel size. Built from the
 * sheet's metadata cards in one place (invariant I9): every caller that
 * measures a node — layout, renderer, overlay — uses the same resolver, so
 * the three never disagree on a node's extent.
 */
export function imageResolver(sheet: Sheet): (id: string) => { w: number; h: number } | null {
  const byId = new Map<string, { w: number; h: number }>();
  for (const att of sheet.attachments) byId.set(att.id, { w: att.w, h: att.h });
  return (id: string) => byId.get(id) ?? null;
}

export interface SlotSize {
  w: number;
  h: number;
}

export type SlotSizes = {
  top: SlotSize | null;
  bottom: SlotSize | null;
  left: SlotSize | null;
  right: SlotSize | null;
};

/**
 * Per-slot image display sizes (I9). imgW comes from the shared
 * style.imageWidth, or the original's width capped at MAX_IMAGE_W; imgH
 * keeps the aspect ratio. The renderer, the editing overlay and the SVG
 * export all call this, so they cannot disagree with the layout on where
 * an image sits inside a box.
 */
export function slotSizes(
  n: MindNode,
  resolveImage?: ((id: string) => { w: number; h: number } | null) | null,
): SlotSizes {
  // A fixed box of a canvas (a diagram shape: width AND height set) keeps its
  // width, so a picture put inside it is scaled to fit between the paddings
  // — otherwise it spilled out of the sides, and the text was measured at
  // the image's width but drawn at the box's, and lost its last lines.
  const s = n.style;
  const fixed = isFixedShapeBox(n);
  const inner = fixed ? Math.max(8, s.width! - (s.padding ?? 10) * 2) : Infinity;
  // Side images share the inner width with the text column: each side gets
  // an equal part of what is left after the minimum text column, so a left
  // AND a right picture never overlap or push the text past the border.
  const sides = (s.imageLeft ? 1 : 0) + (s.imageRight ? 1 : 0);
  const sideFit = fixed && sides > 0 ? Math.max(8, (inner - 24 - TEXT_INSET) / sides - IMAGE_GAP) : Infinity;
  const size = (id: string | undefined, fitW: number): SlotSize | null => {
    if (!id || !resolveImage) return null;
    const att = resolveImage(id);
    if (!att || att.w <= 0) return null;
    const want = s.imageWidth ?? Math.min(att.w, MAX_IMAGE_W);
    const w = Math.min(want, fitW);
    const h = s.imageHeight !== undefined ? s.imageHeight * (w / want) : (w * att.h) / att.w;
    return { w, h };
  };
  return {
    top: size(n.style.image, inner),
    bottom: size(n.style.imageBottom, inner),
    left: size(n.style.imageLeft, sideFit),
    right: size(n.style.imageRight, sideFit),
  };
}

/** A fixed box of a canvas (a diagram shape): width AND height set, not a bare picture. */
export function isFixedShapeBox(n: MindNode): boolean {
  const s = n.style;
  return !!(s.width && s.height && s.freeformPosition && !isBarePicture(n));
}

/**
 * The width a fixed shape box needs so its pictures show at their wanted
 * (unclamped) size. The image resize grows the shape to this instead of
 * clamping the picture at the old border, where the drag used to stop dead.
 */
export function fixedBoxWidthFor(
  n: MindNode,
  resolveImage: (id: string) => { w: number; h: number } | null,
): number {
  const s = n.style;
  const pad = s.padding ?? 10;
  const free = slotSizes({ ...n, style: { ...s, freeformPosition: undefined } }, resolveImage);
  const ins = textInsets(free);
  const side = ins.left + ins.right;
  const mid = Math.max(free.top?.w ?? 0, free.bottom?.w ?? 0, side > 0 ? 24 + TEXT_INSET : 0);
  return Math.ceil(mid + side + pad * 2);
}

export interface PositionedSlot {
  slot: ImageSlot;
  /** The attachment id sitting in this slot (for decoding the bitmap). */
  id: string;
  size: SlotSize;
  x: number;
  y: number;
}

// ---------------------------------------------------------------------------
// Gallery topics (T25)
// ---------------------------------------------------------------------------

/** The grid's shape, derived from the node alone — see `galleryExtent`. */
export interface GalleryExtent {
  /** Extent of the whole grid, captions included. */
  w: number;
  h: number;
  /** Width of one picture. */
  cellW: number;
  /** Height of one picture — `cellW / aspect`, the same for every cell. */
  cellPicH: number;
  /** Picture plus caption band: the pitch of a row, gap excluded. */
  cellH: number;
  cols: number;
  rows: number;
  /** Band reserved under every picture for its caption; 0 when none has one. */
  captionH: number;
  count: number;
  /** Chart mode (`Style.gallery.chart`): framed slots, pictures contained. */
  chart: boolean;
  /** Seamless mode (`Style.gallery.masonry`): cells of their own sizes. */
  masonry: boolean;
  /** Gap between cells — GALLERY_GAP, CHART_GAP for a chart, 0 when seamless. */
  gap: number;
}

/** One placed cell: where its picture goes and which part of it is shown. */
export interface GalleryCell {
  /** Asset id; "" for an empty chart slot. */
  id: string;
  /** Trimmed caption; "" when this cell has none. */
  caption: string;
  /** The cell's rect — what hit-tests, rings and frames use. In a plain
   *  gallery it is also exactly where the picture is painted. */
  x: number;
  y: number;
  w: number;
  h: number;
  /**
   * Where the picture itself is painted, with `crop` applied. Equal to the
   * cell rect in a gallery (cover); inside it, letterboxed, in a chart
   * (contain). The painters read THIS, so the two fits are one code path.
   */
  pic: { x: number; y: number; w: number; h: number };
  /** Seamless mode: how far the exports paint under the next picture, right
   *  and down, so that no viewer shows a hairline between the two. */
  bleed?: { r: number; b: number };
  /**
   * The centred part of the source that fills the cell ("cover"), in
   * NORMALISED 0..1 units of the original. Normalised rather than in pixels
   * because the canvas never holds the original: it holds a bitmap decoded at
   * whatever bucket the zoom asked for, and a fraction multiplies onto that
   * bitmap's own dimensions with nothing to look up. Null when the asset card
   * is missing — the signal to draw the dashed placeholder instead.
   */
  crop: { sx: number; sy: number; sw: number; sh: number } | null;
  /** Baseline-independent rect of the caption band under the picture. */
  captionY: number;
  captionH: number;
}

/**
 * Clip a caption to `maxW`, ending it with an ellipsis when it does not fit.
 *
 * Shared by the canvas, the SVG export and the PDF export (I9). The obvious
 * alternative in SVG — `textLength` with `lengthAdjust` — is not the same
 * picture: it squeezes a long caption into the cell instead of cutting it, and
 * it stretches a SHORT one out to the full width, so the three painters would
 * show three different labels for one document.
 *
 * Binary search over the prefix, not a character walk: a 60-character caption
 * measured one prefix at a time is 60 measurements per cell per frame, and a
 * tier list is forty cells.
 */
export function ellipsizeToWidth(text: string, maxW: number, measure: (s: string) => number): string {
  if (text === "" || measure(text) <= maxW) return text;
  const ell = "…";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(text.slice(0, mid) + ell) <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo) + ell : ell;
}

/**
 * Longest prefix of `text` that measures within `maxW` — never fewer than one
 * character, or a cell narrower than a single glyph would never make progress
 * and `captionLines` would not terminate.
 *
 * Binary search, for the same reason `ellipsizeToWidth` uses one: this runs
 * per cell per frame and a tier list is forty cells.
 */
function fitPrefix(text: string, maxW: number, measure: (s: string) => number): number {
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(text.slice(0, mid)) <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Break a caption into at most `maxLines` lines that each fit `maxW`, the last
 * one ellipsized when the text still has not ended.
 *
 * Shared by the canvas, the SVG export and the PDF export (I9), for the reason
 * `ellipsizeToWidth` is: three painters each deciding where a name breaks is
 * three different labels for one document.
 *
 * The break is where the line FILLS, not at a word boundary. A caption is a
 * file name and "wonder-woman_01.png" is a single word to any word-wrapper, so
 * wrapping on spaces would leave the second line empty and cut the name at
 * exactly the width one line was already worth — which is what the second line
 * was added to fix.
 */
export function captionLines(
  text: string,
  maxW: number,
  measure: (s: string) => number,
  maxLines: number = GALLERY_CAPTION_LINES,
): string[] {
  if (text === "" || maxLines <= 0 || maxW <= 0) return [];
  const lines: string[] = [];
  let rest = text;
  while (rest !== "") {
    if (lines.length === maxLines - 1) {
      // The last line takes whatever is left, cut with the same ellipsis the
      // single-line path uses — one look for a clipped caption, everywhere.
      lines.push(ellipsizeToWidth(rest, maxW, measure));
      return lines;
    }
    if (measure(rest) <= maxW) {
      lines.push(rest);
      return lines;
    }
    const n = fitPrefix(rest, maxW, measure);
    lines.push(rest.slice(0, n));
    rest = rest.slice(n);
  }
  return lines;
}

/**
 * The centred part of a source that fills a box of ratio `targetAspect`
 * (width ÷ height), in normalised 0..1 units — "cover", the rule that lets a
 * grid of mismatched pictures line up.
 *
 * The alternative, letterboxing each picture inside its cell, keeps every
 * pixel but gives every cell a different amount of empty space around it, so
 * the row stops reading as a row. Cropping loses the edges of the frame and
 * keeps the alignment, which is the trade a tier list wants.
 *
 * Null when the size is unknown — the caller draws a placeholder rather than
 * guessing a crop.
 */
export function coverCrop(
  nat: { w: number; h: number } | null,
  targetAspect: number,
): { sx: number; sy: number; sw: number; sh: number } | null {
  if (!nat || nat.w <= 0 || nat.h <= 0 || !(targetAspect > 0)) return null;
  const sourceAspect = nat.w / nat.h;
  // Wider than the cell → the full height is used and the sides are trimmed.
  // Taller → the full width is used and the top and bottom are trimmed.
  const sw = sourceAspect > targetAspect ? targetAspect / sourceAspect : 1;
  const sh = sourceAspect > targetAspect ? 1 : sourceAspect / targetAspect;
  return { sx: (1 - sw) / 2, sy: (1 - sh) / 2, sw, sh };
}

/**
 * Where a cell dropped at (wx, wy) should be inserted among `cells` — an index
 * in 0..cells.length, counting the slots BETWEEN pictures rather than the
 * pictures themselves.
 *
 * Nearest cell centre, then before or after it depending on which side of that
 * centre the pointer is. Vertical distance is weighted into the choice so a
 * multi-row grid picks the row first: a pointer in row two must not insert
 * into row one merely because a row-one cell is horizontally closer.
 *
 * Pure and framework-free, like `nearestImageSide`, and for the same reason —
 * it is a rule the user drives by hand and it is not obvious from watching it
 * once.
 */
export function galleryInsertIndex(
  cells: { x: number; y: number; w: number; h: number }[],
  wx: number,
  wy: number,
): number {
  if (cells.length === 0) return 0;
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    const cx = c.x + c.w / 2;
    const cy = c.y + c.h / 2;
    // Rows dominate: a full row apart must outweigh any horizontal offset
    // inside a row, or a grid inserts into the wrong line.
    const d = Math.abs(wy - cy) * 4 + Math.abs(wx - cx);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  const c = cells[best];
  return wx > c.x + c.w / 2 ? best + 1 : best;
}

/** Thickness and length of a chart's grow slider and its distance outside
 *  the box, in SCREEN px at zooms below 100% (see `chartGrowHandles`). */
export const CHART_GROW_SIZE = 30;
export const CHART_GROW_LEN = 64;
export const CHART_GROW_GAP = 10;

/**
 * The two grow sliders a selected chart shows: one past the right edge, level
 * with the middle of the board (columns), one under the bottom edge, centred
 * on the board (rows). A click adds one; dragging outward adds, inward
 * removes (`chartGrowDelta`). Empty for any other topic. One function for the
 * painter and the hit test, so the slider a user sees is the one a click finds.
 */
export function chartGrowHandles(
  box: { x: number; y: number; w: number; h: number; node: MindNode },
  scale = 1,
): { grow: "row" | "col"; x: number; y: number; w: number; h: number }[] {
  if (!box.node.style.gallery?.chart) return [];
  const { cells } = positionedImageSlots(box, box.node);
  if (cells.length === 0) return [];
  const top = cells[0].y;
  const last = cells[cells.length - 1];
  const bottom = last.y + last.h;
  const left = cells[0].x;
  const right = Math.max(...cells.map((c) => c.x + c.w));
  // Sized in screen px: zoomed out, the slider grows in world units so it
  // stays grabbable; zoomed in, it keeps its 100% size rather than ballooning.
  const k = 1 / Math.min(1, Math.max(0.05, scale));
  const s = CHART_GROW_SIZE * k;
  const len = CHART_GROW_LEN * k;
  const gap = CHART_GROW_GAP * k;
  return [
    // Each slider is long along the axis it slides on: the column one sticks
    // out sideways, the row one downward.
    { grow: "col", x: box.x + box.w + gap, y: (top + bottom) / 2 - s / 2, w: len, h: s },
    { grow: "row", x: (left + right) / 2 - s / 2, y: box.y + box.h + gap, w: s, h: len },
  ];
}

/** World distance between one column (row) of a chart and the next. */
export function chartGrowPitch(box: { x: number; y: number; w: number; h: number; node: MindNode }): { col: number; row: number } {
  const g = box.node.style.gallery;
  const { cells } = positionedImageSlots(box, box.node);
  if (!g || cells.length === 0) return { col: 1, row: 1 };
  const cols = Math.max(1, Math.floor(g.cols ?? CHART_COLS));
  const rows = Math.max(1, Math.ceil(cells.length / cols));
  const left = cells[0].x;
  const right = Math.max(...cells.map((c) => c.x + c.w));
  const top = cells[0].y;
  const bottom = Math.max(...cells.map((c) => c.y + c.h));
  return { col: (right - left + GALLERY_GAP) / cols, row: (bottom - top + GALLERY_GAP) / rows };
}

/**
 * Columns (rows) a slider drag adds — negative removes. `dist` is how far the
 * slider moved outward, in world units; half a pitch is enough to take the
 * next one, and the result never leaves 1..CHART_MAX_SIDE.
 */
export function chartGrowDelta(dist: number, pitch: number, current: number): number {
  const d = Math.round(dist / Math.max(1e-6, pitch));
  return Math.max(1 - current, Math.min(CHART_MAX_SIDE - current, d)) || 0;
}

/**
 * The chart SLOT a drop at (wx, wy) lands in — the cell itself, not a gap: a
 * chart's slots are fixed, so a picture goes into one rather than between two.
 * Nearest centre with rows weighted as in `galleryInsertIndex`, so a drop in
 * the gap between two rows still picks the row the pointer is closer to.
 */
export function chartSlotIndex(
  cells: { x: number; y: number; w: number; h: number }[],
  wx: number,
  wy: number,
): number {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < cells.length; i++) {
    const c = cells[i];
    const d = Math.abs(wy - (c.y + c.h / 2)) * 4 + Math.abs(wx - (c.x + c.w / 2));
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

/**
 * Lay `count` cells into a wrapping grid of `cols` columns, in reading order.
 *
 * The one implementation of "cards in a grid" — the gallery and any future
 * grid-shaped body share it, so a change to the pitch never has to find every
 * copy of the three-line arithmetic.
 */
export function gridCells(
  count: number,
  cols: number,
  cellW: number,
  cellH: number,
  gap: number,
  originX: number,
  originY: number,
): { x: number; y: number; w: number; h: number }[] {
  const out: { x: number; y: number; w: number; h: number }[] = [];
  const perRow = Math.max(1, cols);
  for (let i = 0; i < count; i++) {
    out.push({
      x: originX + (i % perRow) * (cellW + gap),
      y: originY + Math.floor(i / perRow) * (cellH + gap),
      w: cellW,
      h: cellH,
    });
  }
  return out;
}

/**
 * The grid a gallery topic wants, or null when the node is not one.
 *
 * Derived from the NODE ALONE — never from the placed box. That is the whole
 * discipline here: the column count decides the width, so reading the width
 * back to decide the columns is a loop, and resolving that loop differently in
 * the measure and in the painter is how the canvas and the export end up
 * disagreeing about how many pictures fit on a row. Without an explicit
 * `Style.gallery.cols` the grid takes a fixed GALLERY_COLS per row and the box
 * grows to fit it.
 *
 * Captions reserve their band on EVERY cell as soon as ONE cell has a caption.
 * Per-cell reservation staggers the rows, and a grid whose rows do not line up
 * stops reading as a grid.
 */
export function galleryExtent(n: MindNode): GalleryExtent | null {
  const g = n.style.gallery;
  if (g?.masonry) return masonryExtent(g);
  if (!g || g.items.length === 0) return null;
  if (g.chart) return chartExtent(g);
  const count = g.items.length;
  const cellW = Math.max(16, g.cellW ?? GALLERY_CELL_W);
  const aspect = g.aspect && g.aspect > 0 ? g.aspect : GALLERY_ASPECT;
  const cellPicH = Math.max(8, Math.round(cellW / aspect));
  const captionH = g.items.some((it) => (it.caption ?? "").trim() !== "")
    ? GALLERY_CAPTION_GAP + GALLERY_CAPTION_LINES * GALLERY_CAPTION_LINE_H
    : 0;
  const cellH = cellPicH + captionH;

  let cols: number;
  if (g.cols && g.cols > 0) {
    cols = Math.min(count, Math.floor(g.cols));
  } else {
    cols = Math.min(count, GALLERY_COLS);
  }
  const rows = Math.ceil(count / cols);
  return {
    w: cols * cellW + (cols - 1) * GALLERY_GAP,
    h: rows * cellH + (rows - 1) * GALLERY_GAP,
    cellW,
    cellPicH,
    cellH,
    cols,
    rows,
    captionH,
    count,
    chart: false,
    masonry: false,
    gap: GALLERY_GAP,
  };
}

/** The seamless gallery: its width is always four columns, and with no picture
 *  yet it is an empty board to drop the first one on. */
function masonryExtent(g: NonNullable<MindNode["style"]["gallery"]>): GalleryExtent {
  const cellW = Math.max(16, g.cellW ?? MASONRY_COL_W);
  const h = cellW * (g.items.length > 0 ? masonryLayout(g.items).h : MASONRY_EMPTY_H);
  return {
    w: cellW * MASONRY_COLS,
    h,
    cellW,
    cellPicH: cellW,
    cellH: cellW,
    cols: MASONRY_COLS,
    rows: 0,
    captionH: 0,
    count: g.items.length,
    chart: false,
    masonry: true,
    gap: 0,
  };
}

/**
 * The board of a chart topic (`Style.gallery.chart`). Unlike a gallery it
 * never shrinks to its content: the column count is the board's own width,
 * empty slots keep their place, and the title band is reserved on every slot
 * from the start — a chart is a frame waiting for pictures, and a frame that
 * jumped taller at the first title would move everything under it.
 */
function chartExtent(g: NonNullable<MindNode["style"]["gallery"]>): GalleryExtent {
  const count = g.items.length;
  const cellW = Math.max(16, g.cellW ?? CHART_CELL_W);
  const aspect = g.aspect && g.aspect > 0 ? g.aspect : GALLERY_ASPECT;
  const cellPicH = Math.max(8, Math.round(cellW / aspect));
  const captionH = GALLERY_CAPTION_GAP + GALLERY_CAPTION_LINES * GALLERY_CAPTION_LINE_H;
  const cellH = cellPicH + captionH;
  const cols = Math.max(1, Math.floor(g.cols ?? CHART_COLS));
  const rows = Math.max(1, Math.ceil(count / cols));
  return {
    w: cols * cellW + (cols - 1) * CHART_GAP,
    h: rows * cellH + (rows - 1) * CHART_GAP,
    cellW,
    cellPicH,
    cellH,
    cols,
    rows,
    captionH,
    count,
    chart: true,
    masonry: false,
    gap: CHART_GAP,
  };
}

/**
 * Where a picture of natural size `nat` sits inside a `w`×`h` frame when it is
 * shown WHOLE ("contain") — centred, scaled down or up to touch two edges.
 * Shared by the canvas, the SVG and the PDF through `GalleryCell.pic` (I9).
 */
export function containRect(
  nat: { w: number; h: number },
  x: number,
  y: number,
  w: number,
  h: number,
): { x: number; y: number; w: number; h: number } {
  if (nat.w <= 0 || nat.h <= 0) return { x, y, w, h };
  const s = Math.min(w / nat.w, h / nat.h);
  const pw = nat.w * s;
  const ph = nat.h * s;
  return { x: x + (w - pw) / 2, y: y + (h - ph) / 2, w: pw, h: ph };
}

export interface TextInsets {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * How far the text column sits from each edge of the box, padding excluded:
 * an occupied slot reserves its own size PLUS one IMAGE_GAP, an empty slot
 * reserves nothing at all (I9).
 *
 * The distinction is the whole point. Adding the gap unconditionally costs
 * IMAGE_GAP on every side that holds no image — invisible on the canvas, which
 * never reads these numbers, but it narrows the editing overlay's text column
 * and re-wraps the text the instant a topic with an image is double-clicked.
 *
 * `galleryH` is the grid of a gallery topic (T25), which stacks BELOW the text
 * and so reserves from the bottom on exactly the same terms as a bottom image.
 * Folding it in here rather than at each call site is what makes the four
 * readers — the measure, the canvas, the SVG and the PDF — place the title of
 * a gallery topic identically without any of them knowing what a gallery is.
 *
 * Consumed by measureTopic, positionedImageSlots, the RichEditor overlay and
 * the parity harness: all four have to agree on where the text may go.
 */
export function textInsets(slots: SlotSizes, galleryH = 0): TextInsets {
  const reserve = (v: number | undefined): number => (v && v > 0 ? v + IMAGE_GAP : 0);
  return {
    top: reserve(slots.top?.h),
    bottom: reserve(slots.bottom?.h) + reserve(galleryH),
    left: reserve(slots.left?.w),
    right: reserve(slots.right?.w),
  };
}

/**
 * The four image slots pinned to a box (I9): the side images sit just
 * inside the padding, the top/bottom images are centred in the middle
 * column that remains between them. Single source of truth for the layout
 * measure, the canvas renderer, the editing overlay and the SVG export.
 */
export function positionedImageSlots(
  box: { x: number; y: number; w: number; h: number },
  n: MindNode,
  resolveImage?: ((id: string) => { w: number; h: number } | null) | null,
): {
  slots: SlotSizes;
  insets: TextInsets;
  sidePadW: number;
  midL: number;
  midW: number;
  items: PositionedSlot[];
  gallery: GalleryExtent | null;
  cells: GalleryCell[];
  /** Top left corner of the gallery's grid (the box's when there is none). */
  grid: { x: number; y: number };
} {
  const slots = slotSizes(n, resolveImage);
  const gallery = galleryExtent(n);
  const insets = textInsets(slots, gallery?.h ?? 0);
  const sidePadW = insets.left + insets.right;
  // A bare picture is its image, edge to edge.
  const pad = isBarePicture(n) ? 0 : n.style.padding ?? 10;
  const midL = box.x + pad + insets.left;
  const midR = box.x + box.w - pad - insets.right;
  const midW = Math.max(0, midR - midL);
  const items: PositionedSlot[] = [];
  if (slots.top) items.push({ slot: "top", id: n.style.image!, size: slots.top, x: midL + (midW - slots.top.w) / 2, y: box.y + pad });
  if (slots.bottom)
    items.push({ slot: "bottom", id: n.style.imageBottom!, size: slots.bottom, x: midL + (midW - slots.bottom.w) / 2, y: box.y + box.h - pad - slots.bottom.h });
  if (slots.left) items.push({ slot: "left", id: n.style.imageLeft!, size: slots.left, x: box.x + pad, y: box.y + (box.h - slots.left.h) / 2 });
  if (slots.right) items.push({ slot: "right", id: n.style.imageRight!, size: slots.right, x: box.x + box.w - pad - slots.right.w, y: box.y + (box.h - slots.right.h) / 2 });

  // The grid sits at the FOOT of the middle column, just above a bottom image
  // if there is one — the same block the insets reserved for it, read back.
  // `midW` already excludes the grid's own reservation (it is vertical), so
  // the grid centres in the column the side images leave behind.
  const cells: GalleryCell[] = [];
  const grid = { x: box.x, y: box.y };
  if (gallery) {
    const belowGrid = slots.bottom ? slots.bottom.h + IMAGE_GAP : 0;
    const gridTop = box.y + box.h - pad - belowGrid - gallery.h;
    const gridLeft = midL + (midW - gallery.w) / 2;
    const g = n.style.gallery!;
    grid.x = gridLeft;
    grid.y = gridTop;
    if (gallery.masonry) {
      const u = gallery.cellW;
      const { tiles } = masonryLayout(g.items);
      tiles.forEach((t, i) => {
        const { id, caption } = g.items[i];
        const r = { x: gridLeft + t.x * u, y: gridTop + t.y * u, w: t.w * u, h: t.h * u };
        const below = tiles.some((o) => o.y > t.y && o.x < t.x + t.w && o.x + o.w > t.x);
        cells.push({
          id,
          caption: (caption ?? "").trim(),
          ...r,
          pic: r,
          bleed: { r: t.x + t.w < MASONRY_COLS ? MASONRY_BLEED : 0, b: below ? MASONRY_BLEED : 0 },
          crop: coverCrop(id ? resolveImage?.(id) ?? null : null, t.w / t.h),
          captionY: r.y + r.h,
          captionH: 0,
        });
      });
      return { slots, insets, sidePadW, midL, midW, items, gallery, cells, grid };
    }
    // gridCells owns the "cards in a wrapping grid" arithmetic; these cells
    // only add the caption band under each picture (which gridCells must not
    // know about — the caption is gallery chrome, not grid geometry).
    const rects = gridCells(g.items.length, gallery.cols, gallery.cellW, gallery.cellH, gallery.gap, gridLeft, gridTop);
    for (let i = 0; i < g.items.length; i++) {
      const item = g.items[i];
      const r = rects[i];
      const nat = item.id ? resolveImage?.(item.id) ?? null : null;
      // A chart shows the whole picture inside its frame; a gallery crops it
      // to fill the cell. Same `crop` + `pic` pair either way, so the
      // painters have one path: the full source into a letterboxed rect, or
      // a centred part of it into the cell itself.
      const pic = gallery.chart && nat ? containRect(nat, r.x, r.y, r.w, gallery.cellPicH) : { x: r.x, y: r.y, w: r.w, h: gallery.cellPicH };
      cells.push({
        id: item.id,
        caption: (item.caption ?? "").trim(),
        x: r.x,
        y: r.y,
        w: r.w,
        h: gallery.cellPicH,
        pic,
        crop: gallery.chart ? (nat ? { sx: 0, sy: 0, sw: 1, sh: 1 } : null) : coverCrop(nat, gallery.cellW / gallery.cellPicH),
        captionY: r.y + gallery.cellPicH + GALLERY_CAPTION_GAP,
        captionH: gallery.captionH > 0 ? gallery.captionH - GALLERY_CAPTION_GAP : 0,
      });
    }
  }
  return { slots, insets, sidePadW, midL, midW, items, gallery, cells, grid };
}

/**
 * Observable model:
 *   width(topic)  = width(text, wrapped) + paddingLeft + paddingRight + shapeAllowance
 *   height(topic) = height(lines)        + paddingTop  + paddingBottom  + shapeAllowance
 * Explicit style.width/height overrides win; an image (when resolvable) adds
 * its box above the text, separated by IMAGE_GAP.
 */
/**
 * Everything `measureTopicUncached` actually reads, as a string.
 *
 * Derived from the function body, NOT from the Style type: a field missing
 * here means the layout silently reuses a stale size, which shows up as
 * overlapping or clipped topics far from the cause. Colour, underline,
 * strikethrough and alignment are deliberately absent — they change how the
 * text looks, not how much room it needs, and including them would throw the
 * entry away for nothing.
 */
function extentKey(n: MindNode, slots: SlotSizes): string {
  const s = n.style;
  let runs = "";
  for (const r of nodeRuns(n.title, n.titleRuns)) {
    runs += `${r.text}${r.bold ? 1 : 0}${r.italic ? 1 : 0}${r.fontSize ?? ""}${r.listIndent ?? ""}${r.paraGap ? 1 : 0}`;
  }
  // The images contribute only through their RESOLVED sizes: swapping in
  // another picture with the same dimensions leaves the box identical. All
  // four slots take part — a node with a left image measures differently
  // from one whose image moved to the top.
  const sz = (p: SlotSize | null): string => (p ? `${p.w}x${p.h}` : "");
  // The code flag must be in the key: without it a topic promoted to a code
  // block keeps the extent it had as a normal topic (measured with wrap and
  // clamped to MAX_TOPIC_W) until some unrelated edit happens to bust it.
  // The gallery contributes its GRID, not its pictures: the cell count, the
  // cell size, the cell SHAPE, the column count and whether any caption
  // reserves the band are the five things that move the box. Swapping which
  // picture is in a cell — or retyping a caption that stays a caption —
  // legitimately leaves the extent alone, so those must not appear here or
  // every keystroke in the Inspector would mint a cache entry and re-measure
  // the whole sheet.
  //
  // `aspect` earns its place the hard way: it is the divisor of `cellPicH` in
  // galleryExtent, so the Inspector's "Cell shape" select changes the height of
  // every row while touching nothing else in this key. Without it the box kept
  // the height it was first measured at — 42px of dead space one way, and the
  // other way a grid taller than its own box, starting above the topic's top
  // edge and painting over the title.
  const g = s.gallery;
  const seamless = g?.masonry ? masonryExtent(g) : null;
  const gal = seamless
    ? `seamless:${seamless.w}x${seamless.h}`
    : g
    ? `${g.items.length}:${g.cellW ?? ""}:${g.aspect ?? ""}:${g.cols ?? ""}:${g.items.some((it) => (it.caption ?? "").trim() !== "") ? 1 : 0}:${g.chart ? "chart" : ""}`
    : "";
  return `${runs}|${s.code ? "code:" + s.code.lang : ""}|${s.width ?? ""}|${s.height ?? ""}|${s.fontSize ?? ""}|${s.fontFamily ?? ""}|${s.fontWeight ?? ""}|${s.italic ? 1 : 0}|${s.padding ?? ""}|${s.shape ?? ""}|${s.textScaleX ?? 1}|${s.textScaleY ?? 1}|${s.imageWidth ?? ""}|${s.imageHeight ?? ""}|${isBarePicture(n) ? "pic" : ""}|${s.freeformPosition && s.freeTransform !== false ? "ft" : ""}|${sz(slots.top)}|${sz(slots.bottom)}|${sz(slots.left)}|${sz(slots.right)}|${gal}`;
}

/**
 * Measured extents, per measurer (the heuristic and the canvas one disagree by
 * design, so they must not share entries).
 *
 * Why this exists: `layoutSheet` measures EVERY node on every run, and a run
 * was timed at 86–109 ms on a 3001-node map — six frames of frozen UI after
 * each edit. Between two runs a single node changes, so ~3000 of those
 * measurements re-derive an answer that has not moved.
 *
 * Capped by ENTRY COUNT on purpose. That knob was wrong for the bitmap caches,
 * where entries differ in size by orders of magnitude; here every entry is two
 * numbers, so counting them is counting bytes.
 */
const extentCaches = new WeakMap<TextMeasurer, Map<string, Extent>>();
const EXTENT_CACHE_MAX = 20_000;

/**
 * The FIRST tier: each node's last key and extent, held by the node object
 * itself (a WeakMap, so it has no cap and dies with the node).
 *
 * Why the capped map above is not enough on its own: the layout visits every
 * node in the same order on every run, and a FIFO cap smaller than the map
 * evicts each entry just before it is needed again — at 21,000 topics the hit
 * rate fell to zero, a no-change layout went from 61 to 291 ms (800+ ms in the
 * app) and every pan frame re-measured the whole sheet. A slot per node cannot
 * thrash: the cost is one entry per live node, whatever the map's size. The
 * content-keyed map stays behind it for nodes whose object is new (undo,
 * paste, a reloaded document) but whose content was measured before.
 */
const nodeExtents = new WeakMap<TextMeasurer, WeakMap<MindNode, { key: string; extent: Extent }>>();

export function measureTopic(
  n: MindNode,
  measurer: TextMeasurer = HEURISTIC_MEASURER,
  resolveImage?: (id: string) => { w: number; h: number } | null,
): Extent {
  const slots = slotSizes(n, resolveImage);
  const key = extentKey(n, slots);
  let perNode = nodeExtents.get(measurer);
  if (!perNode) {
    perNode = new WeakMap();
    nodeExtents.set(measurer, perNode);
  }
  const own = perNode.get(n);
  if (own && own.key === key) return own.extent;
  let cache = extentCaches.get(measurer);
  if (!cache) {
    cache = new Map();
    extentCaches.set(measurer, cache);
  }
  let out = cache.get(key);
  if (!out) {
    out = measureTopicUncached(n, measurer, resolveImage, slots);
    if (cache.size >= EXTENT_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, out);
  }
  perNode.set(n, { key, extent: out });
  return out;
}

function measureTopicUncached(
  n: MindNode,
  measurer: TextMeasurer = HEURISTIC_MEASURER,
  resolveImage?: (id: string) => { w: number; h: number } | null,
  slots: SlotSizes = slotSizes(n, resolveImage),
): Extent {
  const style = n.style;
  if (style.width && style.height) {
    // A fixed box (a diagram shape, a canvas item, a library shape). Its
    // width is the user's and the text wraps inside it; its height is a
    // MINIMUM: text that needs more grows the box downwards instead of
    // spilling out over the shapes below it (a long paste used to). Empty
    // boxes, pictures, code, canvases and galleries keep their box exactly —
    // but an empty shape holding a picture grows to hold it too.
    const fixed = { w: style.width, h: style.height };
    const empty = !n.title.trim() && !slots.top && !slots.bottom && !slots.left && !slots.right;
    if (empty || style.code || style.freeform || style.gallery || isBarePicture(n)) return fixed;
    const natural = measureTopicUncached({ ...n, style: { ...style, height: undefined } }, measurer, resolveImage, slots);
    return { w: style.width, h: Math.max(style.height, Math.ceil(natural.h)) };
  }
  // A bare picture of a canvas: the box is the image, no padding, no strut.
  if (slots.top && isBarePicture(n)) return { w: slots.top.w, h: slots.top.h };

  // A code topic measures on its own path (T22): it does NOT wrap and DOES
  // keep its leading whitespace — both properties are exactly what the shared
  // wrapRunLines must not do for normal topics, so this lives beside that path
  // instead of inside it. One source line is one box line, never re-flowed; a
  // trailing newline closes the last line instead of opening an empty one (the
  // same rule §3 rule 8 applies to normal blocks).
  if (style.code) {
    const fontSize = style.fontSize ?? 14;
    const pad = style.padding ?? 10;
    const lineCount = n.title === "" ? 1 : n.title.split("\n").length - (n.title.endsWith("\n") ? 1 : 0);
    const lineH = fontSize * LINE_HEIGHT_FACTOR;
    let widest = 0;
    for (const line of n.title.split("\n")) {
      // Leading spaces count toward the line: they are the indentation.
      widest = Math.max(widest, measurer.measure(line, { fontSize, fontFamily: CODE_FONT_STACK }).width);
    }
    const w = style.width
      ? Math.max(MIN_TOPIC_W, style.width)
      : Math.min(MAX_CODE_W, Math.max(MIN_TOPIC_W, Math.ceil(widest) + pad * 2 + TEXT_INSET));
    const h = style.height ?? Math.max(28, lineCount * lineH + pad * 2 + 4 + CODE_TITLEBAR_H);
    return { w, h };
  }

  const fontSize = style.fontSize ?? 14;
  const pad = style.padding ?? 10;
  const topH = slots.top?.h ?? 0;
  const botH = slots.bottom?.h ?? 0;
  const leftH = slots.left?.h ?? 0;
  const rightH = slots.right?.h ?? 0;
  // Side images eat into the width available to the text; the gap counts
  // only when an image is actually present on that side.
  const insets = textInsets(slots);
  const sidePadW = insets.left + insets.right;
  // An explicit width fixes the box and re-wraps the text at it (Xmind-style
  // resize); the height always follows the wrapped content.
  // A fixed box in a freeform canvas (width AND height set: a diagram shape)
  // may be narrower than a map topic — draw.io icons and small symbols are.
  const k = minSizeScale(fontSize);
  const minTopicW = minTopicWidth(style);
  const minW = style.width && style.height && style.freeformPosition ? FREEFORM_MIN_W : minTopicW;
  // Free-transform text of a canvas keeps its line breaks when a drag scales
  // it: the auto-wrap limit follows the font (MAX_TOPIC_W at 14 px). The text
  // column scales exactly with the font and the padding, since the drag scales
  // both; only the fixed TEXT_INSET is kept out of the product. A map topic
  // keeps the fixed limit.
  const autoMaxW = style.freeformPosition && style.freeTransform !== false
    ? Math.max(minTopicW, (MAX_TOPIC_W - TEXT_INSET) * (fontSize / 14) + TEXT_INSET)
    : MAX_TOPIC_W;
  const maxW = style.width ? Math.max(minW, style.width) : autoMaxW;
  const textW = Math.max(24, maxW - pad * 2 - TEXT_INSET - sidePadW);
  const runs = nodeRuns(n.title, n.titleRuns);
  let lines = wrapRunLines(runs, textW, measurer, style);
  // the list indent is part of the line's extent, not free space
  const maxLineW = lines.reduce((acc, l) => Math.max(acc, (l.indent ?? 0) + l.width), 0);
  const gallery = galleryExtent(n);

  // The width clamp caps the TEXT column only — side images legitimately
  // push the box wider than MAX_TOPIC_W, exactly like the top image already
  // could. With no side images sidePadW is 0 and this is the old formula.
  let w = style.width
    ? Math.max(minW, style.width)
    : Math.min(autoMaxW, Math.max(minTopicW, Math.ceil(maxLineW) + pad * 2 + TEXT_INSET)) + sidePadW;
  // The middle column must fit the top/bottom images and the gallery grid
  // (the side columns are already part of sidePadW). The grid's own width is
  // already bounded — GALLERY_COLS cells by default, or an explicit `cols` —
  // so this widens the box without unbounding it.
  const maxTopBotW = Math.max(slots.top?.w ?? 0, slots.bottom?.w ?? 0, gallery?.w ?? 0);
  if (maxTopBotW > 0) w = Math.max(w, maxTopBotW + pad * 2 + sidePadW);
  // ... and it can never collapse below the minimum text width.
  w = Math.max(w, sidePadW + (24 * k + TEXT_INSET) + pad * 2);
  // A grid or a top/bottom image wider than the text clamp widened the box
  // AFTER the text was wrapped. The canvas and the editing overlay wrap at the
  // box they are given (renderer: `p.w - pad*2 - TEXT_INSET - sidePadW`), so
  // the title must be re-wrapped at that same width here — otherwise a long
  // title over a gallery was measured on more lines than are ever drawn and
  // the box kept their height as empty space (§3: one wrap width, both sides).
  const finalTextW = Math.max(24, w - pad * 2 - TEXT_INSET - sidePadW);
  if (finalTextW > textW) lines = wrapRunLines(runs, finalTextW, measurer, style);

  // An empty title still yields one strut line; "has text" means real content.
  const hasText = lines.some((l) => l.segments.length > 0);
  const textH = lines.reduce((acc, l) => acc + (l.height ?? fontSize * LINE_HEIGHT_FACTOR) + (l.gapPx ?? 0), 0);

  // Middle column: top image, text, gallery grid, bottom image. A gap
  // separates each present block from the next but never appears when nothing
  // is on that side — text-only nodes keep their exact old height.
  const galH = gallery?.h ?? 0;
  let midH = topH + botH + galH;
  if (topH > 0 && (hasText || galH > 0 || botH > 0)) midH += IMAGE_GAP; // top image → next block
  if (hasText && (galH > 0 || botH > 0)) midH += IMAGE_GAP; // text → grid or bottom image
  if (galH > 0 && botH > 0) midH += IMAGE_GAP; // grid → bottom image
  if (hasText) midH += textH;
  // Side images sit beside the middle column; the box fits the taller one.
  const sideH = Math.max(leftH, rightH);
  const contentH = Math.max(midH, sideH);

  // With an image the box is content + padding; without one, the previous
  // formula is untouched (the strut line included).
  let h = style.height ?? Math.max(28 * k, contentH > 0 ? contentH + pad * 2 + 4 * k : textH + pad * 2 + 4 * k);

  const shape = style.shape ?? "rounded";
  if (shape === "circle") {
    const d = Math.max(w, h);
    return { w: d, h: d };
  }
  if (shape === "diamond") {
    w += fontSize;
    h += fontSize;
  } else if (shape === "hexagon") {
    w += 14;
    h += 10;
  }
  const sx = style.textScaleX ?? 1;
  const sy = style.textScaleY ?? 1;
  if (sx !== 1 || sy !== 1) {
    // The floor shrinks with the text like the others (minSizeScale).
    const floor = 16 * k;
    w = Math.max(floor, Math.round(w * sx));
    h = Math.max(floor, Math.round(h * sy));
  }
  return { w, h };
}

export function measureNode(n: MindNode, measurer?: TextMeasurer, resolveImage?: (id: string) => { w: number; h: number } | null): Extent {
  return measureTopic(n, measurer, resolveImage);
}
