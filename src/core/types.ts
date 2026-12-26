/**
 * R-node — document schema (version 0.1).
 *
 * The schema is the single source of truth shared by every client (desktop,
 * web, mobile) and by the Rust document engine that will take over
 * persistence/layout on the desktop build. It is plain, serializable JSON.
 *
 * Design rules (from the product spec):
 *  - IDs everywhere, never array indices, for references.
 *  - Relationships are independent from parent/child hierarchy.
 *  - Versioned schema with migrations.
 */

export const SCHEMA_VERSION = "0.1.0";

/** Main topics and subtopics: Xmind face at 16 px, weight 500. */
export const TOPIC_FONT_SIZE = 16;
export const TOPIC_FONT_WEIGHT = 500;
/** Bumped when the defaults above change; documents older than this are
 *  migrated on open (EditorStore.validateImportedDoc). */
export const FONT_DEFAULTS_VERSION = 2;

// ---------------------------------------------------------------------------
// Core enums
// ---------------------------------------------------------------------------

export type NodeType =
  | "central" // root of a mind-map sheet (one per sheet)
  | "main" // direct child of central topic
  | "subtopic" // any regular descendant
  | "floating" // free, unparented topic
  | "summary" // groups a range of topics
  | "callout"; // annotation box linked to a topic

export type StructureType =
  | "mindmap" // classic radial mind map
  | "logic" // top-to-bottom / left-to-right reasoning chart
  | "tree" // hierarchical tree
  | "org" // org chart
  | "timeline" // chronological
  | "fishbone" // Ishikawa
  | "matrix" // rows x columns
  | "treetable" // hierarchical rows + columns
  | "freeform" // grid/free canvas
  | "diagram"; // draw.io-like: free shapes, Tab grows a tree of shapes with arrows

export type Orientation = "horizontal" | "vertical";

export type ConnectorStyle = "curved" | "straight" | "elbow";

export type TaskStatus = "not-started" | "in-progress" | "blocked" | "completed" | "cancelled";

export type Priority = "none" | "low" | "medium" | "high" | "urgent";

export type TopicShape =
  | "custom" // silhouette drawn from Style.shapeParts (T24)
  | "rounded"
  | "rect"
  | "capsule"
  | "circle"
  | "diamond"
  | "hexagon"
  | "cloud"
  // Diagram outlines (src/core/diagramShapes.ts), draw.io's basic set.
  | "ellipse"
  | "cylinder"
  | "document"
  | "parallelogram"
  | "triangle"
  | "process"
  | "note"
  | "actor"
  | "trapezoid"
  | "manualInput"
  | "delay"
  | "offPage"
  | "internalStorage"
  | "multiDocument"
  | "step"
  | "arrowRight"
  | "doubleArrow"
  | "cross"
  | "star"
  | "octagon"
  | "cube"
  | "callout"
  | "underline"
  | "none";

// ---------------------------------------------------------------------------
// Style
// ---------------------------------------------------------------------------

/** Paint that either names a theme token or states a colour outright. */
export type ShapePaint = "accent" | "surface" | "text" | "muted" | (string & {});

/** One painted path of a custom shape (T24). See `Style.shapeParts`. */
export interface ShapePart {
  /** SVG path data in a 0..1 box, origin top-left. */
  d: string;
  fill?: ShapePaint;
  stroke?: ShapePaint;
  /** In the same 0..1 units as `d`, so it scales with the node. */
  strokeWidth?: number;
  /** "evenodd" is how a subpath cuts a hole. */
  rule?: "nonzero" | "evenodd";
}

/** Which of the four edges of a topic box an image is attached to. */
export type ImageSlot = "top" | "bottom" | "left" | "right";

/** A picture hung on the outside of a topic's border (layout/sideImages.ts). */
export interface SideImage {
  id: string;
  side: ImageSlot;
  /** Its centre along that side, 0 (left or top end) to 1. */
  at: number;
  /** Display width, map units; the height follows the picture. */
  w: number;
}

/**
 * One cell of a gallery topic (T25): an attachment id plus the caption drawn
 * under it.
 *
 * The caption lives HERE and not on `AttachmentInfo` because that card is
 * per-ASSET and an asset is content-addressed: the same picture dropped into
 * two tiers is one card, so a caption stored there would rename both. The
 * caption is a property of this image IN THIS NODE, which is exactly what a
 * cell is.
 *
 * It is deliberately a plain string, not a `TextRun[]`. A rich caption would
 * need the Lexical overlay to edit it, and that overlay is a second renderer
 * over the same text — the §3 parity contract in full, for a label that is
 * one short line. Captions are edited in the Inspector and painted by the
 * canvas alone, so the parity contract never applies to them.
 */
export interface GalleryItem {
  /** SHA-256 of the asset — the same id `Style.image` and the slots use.
   *  "" only in a chart (`gallery.chart`): an empty slot. */
  id: string;
  /** Single-line label under the cell. Newlines are not meaningful here. */
  caption?: string;
  /**
   * Chart only: the id of this slot's NOTE — a floating topic carrying
   * `Style.chartNote` that points back at this chart. Selecting the slot
   * opens it to the slot's right. The pair is checked both ways
   * (`chartSlotNote`): a copied chart keeps the id but not the note, and a
   * dangling id is simply "no note".
   */
  noteId?: string;
  /**
   * Seamless gallery only (`gallery.masonry`, see layout/masonry.ts). `ratio`
   * is the picture's own width ÷ height, kept here so the layout needs nothing
   * but the node. `col` is the column it sits in, `span` how many columns it
   * covers, and `tall` the height the user gave it, in column widths (absent =
   * the picture's own proportions).
   */
  ratio?: number;
  col?: number;
  span?: number;
  tall?: number;
}

/**
 * One question of a quiz (`Style.quiz`). Exactly four answers by design: the
 * payload is produced by an LLM from the "copy as quiz prompt" text, and a
 * fixed count is what makes it parseable without a negotiation round. `correct`
 * is the index 0..3 into `answers`.
 */
export interface QuizQuestion {
  q: string;
  answers: string[];
  correct: number;
  explain?: string;
  /** Topics in the copied outline that support this question. Optional for old quizzes. */
  sourceNodeIds?: string[];
}

/**
 * A quiz carried by a topic, but never drawn on the canvas: the topic looks
 * like any other and the quiz is opened from its right-click menu. Stored in
 * `Style` as a presentation-adjacent variant (same rule as `code` and
 * `gallery`) — no `NodeType`, no schema migration, no second renderer.
 *
 * Scores and latest answers live in the document and are written together
 * through a `setStyle` op, so one Ctrl+Z undoes a run's result.
 */
export interface QuizInfo {
  /** Stable id within the topic — keying, opening and scoring address a quiz
   *  by id, never by array index (the list is editable). */
  id: string;
  name?: string;
  questions: QuizQuestion[];
  score?: { last: number; best: number; attempts: number };
  /** Answer indices from the latest completed attempt, in question order. */
  lastAnswers?: number[];
}

/** How well the user knows a flashcard: red "don't know", yellow "partly",
 *  green "know it". Absent until the card is rated once. */
export type FlashcardRating = "red" | "yellow" | "green";

/** One flashcard: `term` is the front, `definition` the back, `topic` the
 *  subject label shown above both. */
export interface Flashcard {
  topic?: string;
  term: string;
  definition: string;
  rating?: FlashcardRating;
}

/**
 * A deck of flashcards carried by a topic — the sibling of `QuizInfo`, same
 * rules: never drawn on the canvas, opened from the right-click menu, stored
 * in `Style` and written through `setStyle` so a rating undoes like any edit.
 */
export interface FlashcardDeck {
  /** Stable id within the topic; decks are addressed by id, never by index. */
  id: string;
  name?: string;
  cards: Flashcard[];
}

/**
 * How an outline is drawn. "none" is an explicit choice — no outline at all,
 * not even the theme's hairline — which is why it is a style and not the
 * absence of one.
 */
export type BorderStyle = "solid" | "dashed" | "dotted" | "dashdot" | "double" | "none";
export const BORDER_STYLES: BorderStyle[] = ["solid", "dashed", "dotted", "dashdot", "double", "none"];

/** `Style.stroke` value meaning "the branch colour, resolved at paint time". */
export const BRANCH_STROKE = "branch";

/** Outline thickness when a topic has its own outline but no width chosen. */
export const DEFAULT_NODE_BORDER_WIDTH = 2;

/**
 * A resolved outline, ready to paint. Dash lengths are in the same units as
 * `width` and already grown with it, so a thick dashed line still reads as
 * dashes. `double` draws two lines a third of `width` thick, at the outer and
 * inner thirds of the band.
 */
export interface ResolvedBorder {
  color: string;
  width: number;
  dash: number[];
  cap: "butt" | "round";
  double: boolean;
}

/** Dash pattern for an outline `width` thick — shared by topic outlines and
 *  group boundaries so the two look like one family. */
export function borderDash(style: BorderStyle | undefined, width: number): { dash: number[]; cap: "butt" | "round" } {
  switch (style) {
    case "dashed":
      return { dash: [Math.max(6, width * 3.5), Math.max(4, width * 2.2)], cap: "butt" };
    case "dotted":
      // A near-zero dash with round caps is a dot `width` across; the gap
      // must clear the two half-caps that grow into it.
      return { dash: [0.01, Math.max(3, width * 2.2)], cap: "round" };
    case "dashdot":
      return { dash: [Math.max(6, width * 4), width + 4, 0.01, width + 4], cap: "round" };
    default:
      return { dash: [], cap: "butt" };
  }
}

/**
 * One pen stroke on a freeform canvas or a map topic. `path` is flat
 * `[x, y, ...]`, measured from `inkOrigin` (layout/inkOrigin.ts); no `color`
 * means the theme's text colour.
 */
export interface InkStroke {
  path: number[];
  /** Constant thickness, in map units (pixels at 100% zoom). */
  width: number;
  color?: string;
  /** A highlighter stroke: see-through, so the text under it stays readable. */
  mark?: boolean;
}

export interface Style {
  /** Topic containing freely positioned document nodes. */
  freeform?: boolean;
  /**
   * A purely visual frame in a canvas (an "AWS Cloud" or "VPC" box drawn
   * behind other items): it holds nothing, and only its border and title
   * strip take clicks — inside it the pointer reaches the canvas and the
   * items under it, so a marquee or a click works through it.
   */
  frame?: boolean;
  /**
   * The label is painted by R-node at the top or bottom of the box (plain,
   * wrapped, aligned by `align`) instead of centred rich text: a frame's
   * title, an actor's name. Such a label is renamed in the Inspector, not in
   * place, so no second renderer draws it.
   */
  titleAt?: "top" | "bottom";
  /**
   * A freeform canvas drawn as a diagram CONTAINER (draw.io swimlane / group
   * box, a VPC around its subnets): no grid, no hint, the title centred in the
   * band, which `headerFill` paints as a swimlane header. It is still a canvas
   * in every other way: items live inside it, move with it, grow it.
   */
  container?: { headerFill?: string };
  /** Handwriting on a freeform canvas or a map topic, oldest first (see core/ink.ts). */
  ink?: InkStroke[];
  /** Pictures hung on the outside of the border; they do not change the box. */
  sideImages?: SideImage[];
  /**
   * The id of a freeform canvas's note: a floating topic whose `chartNote`
   * points back here. Valid only when both sides agree (`freeformNote`).
   */
  canvasNote?: string;
  /** Position relative to the parent inside a freeform topic. */
  freeformPosition?: { x: number; y: number };
  /** Legacy (read by nothing): a Tab child once moved by hand. Tab children
   *  now always take their slot in the tree layout, like mind-map topics. */
  diagramPinned?: boolean;
  /**
   * A "gravitating" child: instead of taking a slot in its parent's branch it
   * sits ON the parent's box, at this offset of its top-left from the
   * parent's top-left. At most 2/3 of it may stick out on each axis (the
   * layout clamps; see core/orbit.ts). No connector is drawn to it.
   */
  orbit?: { x: number; y: number };
  /** When true on a freeform item, corner-resizing scales text size proportionally instead of only resizing the box. */
  freeTransform?: boolean;
  /** Non-uniform horizontal/vertical text stretch factor (1 = normal). */
  textScaleX?: number;
  textScaleY?: number;
  fill?: string;
  /**
   * Outline colour: a hex, or BRANCH_STROKE to follow the branch palette at
   * paint time (so the outline changes with the theme instead of freezing
   * one theme's colour into the document).
   *
   * The three outline fields form one choice: when ANY of them is set the
   * topic wears its own outline and the absent ones take their defaults
   * (branch colour, DEFAULT_NODE_BORDER_WIDTH, solid). With none set the
   * theme's hairline is drawn, as it always was. `Renderer.nodeBorder` is the
   * one place that applies this rule — canvas, SVG and PDF all ask it.
   */
  stroke?: string;
  /** Outline thickness in world units (it scales with zoom, like the box). */
  borderWidth?: number;
  borderStyle?: BorderStyle;
  cornerRadius?: number;
  shape?: TopicShape;
  textColor?: string;
  fontSize?: number;
  fontWeight?: number;
  fontFamily?: string;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  opacity?: number;
  shadow?: boolean;
  icon?: string;
  /** Attachment id of the TOP image (kept as `image` for backwards
   *  compatibility with every saved document, op and export that predates
   *  the side slots). The other three slots live in imageBottom/Left/Right
   *  and all four share `imageWidth` as their display size. */
  image?: string;
  imageBottom?: string;
  imageLeft?: string;
  imageRight?: string;
  /** Display width of the image(s) in world units; height follows the aspect ratio. */
  imageWidth?: number;
  /** Display height when a free transform stretched the picture off its aspect ratio. */
  imageHeight?: number;
  /**
   * Turns the topic into a GALLERY (T25): an ordered grid of captioned images
   * filling the body under the title — a tier-list row, a mood board, a cast
   * list. A presentation variant like `code` and `shapeParts`, deliberately
   * not a `NodeType`: that enum drives topology and layout, and a grid of
   * pictures inside one box changes neither.
   *
   * Why this is not "more image slots". `ImageSlot` names an EDGE of the box
   * and there are four of them by construction; the count is the point, and
   * every consumer — hit-test, drag & drop, the resize handle, the editing
   * overlay's insets — is written against those four names. A gallery has no
   * edge and no fixed count, so it is a different thing wearing the same
   * word. The two compose: a gallery topic may still carry side images.
   */
  gallery?: {
    /** Cells in paint order. An empty array is a gallery with no pictures yet. */
    items: GalleryItem[];
    /** Cell width in world units. Absent = GALLERY_CELL_W. */
    cellW?: number;
    /**
     * Cell width ÷ height. Absent = GALLERY_ASPECT (square).
     *
     * EVERY cell gets this shape, whatever the pictures are: each is cropped
     * to its centre to fill the box, never letterboxed and never stretched.
     * That is the whole reason the grid reads as a grid — a tier row of
     * portraits, screenshots and banners at their own aspect ratios is a
     * ragged pile, and lining them up is what makes it a tier list.
     */
    aspect?: number;
    /** Fixed column count. Absent or 0 = wrap to whatever the box allows. */
    cols?: number;
    /**
     * CHART mode: a fixed `cols` × rows board of slots (a topsters/chartr
     * chart) instead of a list that wraps. `items.length` is always a
     * multiple of `cols`, and an EMPTY slot is an item whose `id` is "" —
     * the board's shape is what the user built, so a hole must survive
     * removing its picture. Pictures are fitted whole ("contain") inside a
     * square frame rather than cropped, and every slot reserves its title
     * band, filled or not.
     */
    chart?: boolean;
    /**
     * SEAMLESS mode: four columns of one fixed width (`cellW`), no gap, every
     * picture at its own proportions. Captions are kept but not drawn. Like a
     * chart, it stays a gallery when its last picture goes.
     */
    masonry?: boolean;
  };
  /**
   * The quizzes attached to this topic (see `QuizInfo`). Nothing renders them:
   * the topic is an ordinary topic, and the quizzes are reached from its
   * right-click menu as a strip of squares (each square opens one). A topic may
   * hold several. A presentation-adjacent variant, deliberately not a
   * `NodeType` — that enum drives topology and layout, and a quiz changes
   * neither.
   */
  quizzes?: QuizInfo[];
  /**
   * Marks a floating topic as the NOTE of a chart slot (see
   * `GalleryItem.noteId`). A note is an ordinary topic — rich title, styles,
   * the one editor overlay — drawn only while its slot or the note itself is
   * selected, and placed by the layout just right of its slot.
   */
  chartNote?: { chartId: string };
  /** Show study arrows for mistakes in this topic's quizzes. */
  showQuizMistakes?: boolean;
  /** Flashcard decks attached to this topic (see `FlashcardDeck`); reached
   *  from the right-click menu like `quizzes`, never rendered. */
  flashcards?: FlashcardDeck[];
  link?: string;
  /**
   * Marks the topic as a read-only code block (T22). The SOURCE lives in
   * `title`, newlines and all; the colours are NOT stored — they are derived
   * at paint time from the theme, so one document reads correctly in both
   * light and dark. A presentation variant, deliberately not a `NodeType`:
   * that enum drives topology and layout, and a code block changes neither.
   */
  code?: { lang: string };
  /**
   * Artwork for a `shape: "custom"` topic (T24), painted in order: silhouette
   * first, details on top. Every `d` is SVG path data in a NORMALISED 0..1 box,
   * scaled onto the node's rect at paint time, so one drawing works at any size.
   *
   * Colours ARE stored here, unlike anywhere else in this schema. T22 and T23
   * both strip colour because it had to contrast with something the theme owns
   * — text against a fill — so saving it fixed half of a pairing that later
   * changed. A shape's colours contrast with EACH OTHER, inside the shape: a
   * yellow moon is yellow on a light map and on a dark one. Here colour is
   * content. A part may still follow the palette by naming a token
   * (`accent` | `surface` | `text` | `muted`) instead of a hex.
   */
  shapeParts?: ShapePart[];
  padding?: number;
  align?: "left" | "center";
  width?: number;
  height?: number;
  rotation?: number;
  locked?: boolean;
  hidden?: boolean;
}

export const DEFAULT_STYLE: Style = {
  fill: undefined, // → theme branch palette
  stroke: "transparent",
  borderWidth: 0,
  borderStyle: "solid",
  cornerRadius: 10,
  shape: "rounded",
  textColor: undefined, // → theme
  fontSize: 14,
  fontWeight: 400,
  italic: false,
  underline: false,
  strikethrough: false,
  opacity: 1,
  shadow: false,
  icon: undefined,
  padding: 10,
  align: "center",
};

// ---------------------------------------------------------------------------
// Rich text (topic titles)
// ---------------------------------------------------------------------------

/**
 * A styled segment of a topic title. The title is rendered as a sequence of
 * runs: plain text plus per-run emphasis and color. A missing color inherits
 * the theme/branch text color of the node.
 *
 * Block-level semantics (so pasted content keeps its spatial structure,
 * Draw.io-style): a run may open a paragraph gap, carry its own font size
 * (headings), or start a bullet-list item at a given nesting depth.
 */
export interface TextRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** CSS color; when absent the node/theme text color is used. */
  color?: string;
  /** Per-run font size in px (headings). Absent = node font size. */
  fontSize?: number;
  /** Extra vertical gap before this run's paragraph (past  a block boundary). */
  paraGap?: boolean;
  /** >0 → this run starts a bullet-list item at this depth (1 = top level). */
  listIndent?: number;
}

// ---------------------------------------------------------------------------
// Task
// ---------------------------------------------------------------------------

export interface TaskInfo {
  status: TaskStatus;
  priority: Priority;
  progress: number; // 0..100, 0 = not tracked
  assignee?: string;
  startDate?: string; // ISO date
  dueDate?: string;
  durationDays?: number;
  description?: string;
}

// ---------------------------------------------------------------------------
// Node
// ---------------------------------------------------------------------------

export interface Position {
  x: number;
  y: number;
  manual: boolean; // true = user-placed (layout engine must preserve)
  /** Locks a direct child of the central topic while its descendants reflow. */
  branchFree?: boolean;
  /** Legacy optional displacement retained for document compatibility. */
  offsetX?: number;
  offsetY?: number;
}

export interface MindNode {
  id: string;
  type: NodeType;
  parentId: string | null;
  childrenIds: string[];
  /** Plain-text title — always kept in sync with titleRuns (single run). */
  title: string;
  /**
   * Styled segments of the title. When absent the title is a single plain
   * run; every title mutation (styled or not) updates both fields so all
   * existing consumers (search, export, outliner, tests) keep working.
   */
  titleRuns?: TextRun[];
  position: Position;
  style: Style;
  collapsed: boolean;
  labels: string[];
  markers: string[];
  notes: string;
  task: TaskInfo | null;
  metadata: { createdAt: string; updatedAt: string };
}

// ---------------------------------------------------------------------------
// Relationships (independent from hierarchy)
// ---------------------------------------------------------------------------

export interface Relationship {
  id: string;
  fromId: string;
  toId: string;
  label?: string;
  color?: string;
  lineStyle?: "solid" | "dashed" | "dotted";
  /**
   * Line GEOMETRY, as opposed to `lineStyle`'s dash pattern. Absent means
   * "curved", so every document written before this field keeps the look it
   * has. Shape templates set it to "straight" (T23); the renderer honours it
   * from T24 on. The union is the one `StructureConfig` already uses — the
   * alternative was a second, parallel vocabulary for the same idea.
   */
  connector?: ConnectorStyle;
  bidirectional?: boolean;
  /**
   * Where the line meets each box, as a fraction of the box (0..1 on both
   * axes, always on the border). Absent = floating: the line aims at the
   * centre and is cut at the border, the look every older document has.
   */
  fromAnchor?: RelAnchor;
  toAnchor?: RelAnchor;
  /** Head at the target. Absent = "triangle". */
  endArrow?: ArrowHead;
  /** Head at the source. Absent = "triangle" if `bidirectional`, else none. */
  startArrow?: ArrowHead;
  /** Stroke width in world units. Absent = 1.5 (REL_WIDTH). */
  width?: number;
  /**
   * Bend points the line passes through (draw.io waypoints), in order from
   * source to target. Relative to the canvas holding the source item (its
   * top-left), or, off a canvas, to the midpoint of the two boxes' centres —
   * see `waypointOrigin`. Absent/empty = the automatic route.
   */
  waypoints?: RelAnchor[];
  /** Where the label sits, as an offset from the route's midpoint. Absent = on it. */
  labelOffset?: RelAnchor;
  /**
   * Drawn by Tab in a diagram: the target is a CHILD of the source in the
   * diagram's tree, and is laid out beside it (store.diagramTab). The arrow is
   * otherwise an ordinary, editable arrow.
   */
  tree?: boolean;
}

/** A point on a box border, as fractions of the box's width and height. */
export interface RelAnchor {
  x: number;
  y: number;
}

export type ArrowHead = "none" | "triangle" | "open" | "diamond" | "circle";

// ---------------------------------------------------------------------------
// Groups & summaries (drawn over the map, derived from member geometry)
// ---------------------------------------------------------------------------

export interface Group {
  id: string;
  /**
   * Topics enclosed by the boundary: exactly these, not their children. Any
   * topics may be grouped — siblings, cousins, a topic and its grandchild —
   * and the box is the union of their boxes. The layout makes room for it in
   * every column the members sit in (see `groupRuns`).
   */
  memberIds: string[];
  /** Title shown in a tab on the boundary's top edge. Empty/absent = no tab. */
  label?: string;
  /** Hide the tab without losing the title. Absent = shown. */
  hideLabel?: boolean;
  /** Line style. Absent = "dashed", the look every older group has. */
  lineStyle?: BorderStyle;
  /** Box outline. Absent = "rounded". */
  shape?: GroupShape;
  /** Fill colour, painted at GROUP_FILL_ALPHA. Absent = no fill. */
  fill?: string;
  /**
   * Boundary colour. Absent means the theme’s muted grey, so every document
   * written before this field keeps the look it has — same field name and same
   * “absent = the theme decides” rule as `Relationship.color`.
   */
  color?: string;
  /**
   * Boundary thickness in SCREEN pixels: the renderer divides it by the camera
   * scale, so a boundary stays as thick as it was drawn at every zoom level,
   * exactly like the hairline it replaces. Absent = DEFAULT_GROUP_BORDER_WIDTH.
   */
  borderWidth?: number;
  /** Quizzes attached to this group (opened from the group's right-click menu). */
  quizzes?: QuizInfo[];
  /** Show study arrows on missed topics for this group's quizzes. */
  showQuizMistakes?: boolean;
  /** Flashcard decks attached to this group (opened from the group's right-click menu). */
  flashcards?: FlashcardDeck[];
  /**
   * A LINK: a group that is invisible on the map. It is drawn only while one
   * of its topics (or the link itself) is selected, or while "Show links" is
   * on; it never takes room in the layout and is not exported. Everything
   * else — title, menu, quizzes, flashcards — is a group's.
   */
  link?: boolean;
}

/**
 * The thickness a boundary is drawn with when `Group.borderWidth` is absent.
 * It lives next to the field because two sides read it — the renderer to paint
 * and the Inspector to show which preset is selected — and a second hand-written
 * 1.5 in the UI is how the two quietly disagree.
 */
export const DEFAULT_GROUP_BORDER_WIDTH = 1.5;

/**
 * Dash pattern of a group line `width` screen pixels thick. "dashed" (and
 * absent) keeps the pattern every existing group was drawn with; the other
 * styles share the topic outline's rule.
 */
export function groupDash(style: BorderStyle | undefined, width: number): { dash: number[]; cap: "butt" | "round" } {
  if (style === undefined || style === "dashed") return { dash: [Math.max(7, width * 4), Math.max(5, width * 2.6)], cap: "butt" };
  return borderDash(style, width);
}

export type GroupShape = "rounded" | "rect" | "wave";
export const GROUP_SHAPES: GroupShape[] = ["rounded", "rect", "wave"];

/** How strongly a group's fill tints the map under it: a tint, never a slab
 *  that hides the connectors. */
export const GROUP_FILL_ALPHA = 0.12;

/** The tab text a group shows, or null for no tab. */
export function groupLabel(g: Group): string | null {
  const t = g.label?.trim();
  return t && !g.hideLabel ? t : null;
}

/**
 * A group's members split by parent, each run in its parent's child order.
 * These are the columns the layout has to open room in: a group of siblings
 * is one run, a group of cousins one run per parent. The root has no column
 * and is left out.
 */
export function groupRuns(sheet: Sheet, g: Group): { parentId: string; members: string[] }[] {
  const set = new Set(g.memberIds);
  const parents = new Set<string>();
  for (const id of set) {
    const p = sheet.nodes[id]?.parentId;
    if (p && sheet.nodes[p]) parents.add(p);
  }
  return [...parents].map((parentId) => ({ parentId, members: sheet.nodes[parentId].childrenIds.filter((id) => set.has(id)) }));
}

export interface Summary {
  id: string;
  /** Topic ids spanned by the brace (usually a contiguous sibling range). */
  memberIds: string[];
  label?: string;
}

// ---------------------------------------------------------------------------
// Structure config
// ---------------------------------------------------------------------------

export interface StructureConfig {
  structureType: StructureType;
  orientation: Orientation;
  padding: number;
  compactMode: boolean;
  autoBalance: boolean;
  /** Keep main topics fixed; only their internal subtopics are auto-laid out. */
  freePositioningBranches: boolean;
  allowManualPositioning: boolean;
  connectorStyle: ConnectorStyle;
}

export const DEFAULT_STRUCTURE: StructureConfig = {
  structureType: "mindmap",
  orientation: "horizontal",
  padding: 18,
  compactMode: false,
  autoBalance: true,
  freePositioningBranches: false,
  allowManualPositioning: true,
  connectorStyle: "curved",
};

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

/**
 * Metadata card for an image attached to the map, kept INSIDE the document.
 * The bytes never live here: they are stored in the AssetStore (IndexedDB),
 * addressed by content — `id` is the SHA-256 of the original file and the
 * key of the asset in the store. `Style.image` on a node references the same
 * id, so one asset can be shared by many nodes.
 */
export interface AttachmentInfo {
  id: string; // SHA-256 of the original bytes — the key in the AssetStore
  mime: string; // image/png | image/jpeg | image/gif | image/webp
  w: number; // intrinsic pixels of the ORIGINAL
  h: number;
  bytes: number; // weight of the original, shown to the user
  name?: string;
  alt?: string;
  /**
   * The original bytes are gone: the asset came from a compact .rnode.zip
   * import, which carries only display levels (AGENT_GUIDE I11). A complete
   * export of this document exports the resized level and must say so.
   */
  originalLost?: boolean;
}

// ---------------------------------------------------------------------------
// Sheet & Document
// ---------------------------------------------------------------------------

export interface Sheet {
  sheetId: string;
  title: string;
  structure: StructureConfig;
  rootNodeId: string;
  /** nodes keyed by id — the single source of truth for the tree */
  nodes: Record<string, MindNode>;
  relationships: Relationship[];
  boundaries: Group[];
  summaries: Summary[];
  callouts: unknown[];
  labels: string[];
  zones: unknown[];
  attachments: AttachmentInfo[];
  comments: unknown[];
  presentation: Record<string, unknown>;
}

export interface RnodeDocument {
  schemaVersion: string;
  documentId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  pinned: boolean;
  settings: {
    theme: "light" | "dark" | "vanilla" | "matte" | "fog" | "xmind";
    background?: string;
    /** Canvas pattern; unset = the theme's own (lines; none on Matte). */
    grid?: "lines" | "dots" | "graph" | "fine" | "none";
    showOutliner: boolean;
    showInspector: boolean;
    /** Which topic font defaults the document was written with (see
     *  FONT_DEFAULTS_VERSION). Absent = the original 14/600 main, 12/400 sub. */
    fontDefaults?: number;
  };
  themeId: string;
  sheets: Sheet[];
}
