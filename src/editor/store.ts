import { canOrbit, clampOrbit } from "../core/orbit";
import { freeformOwner, endpointFreeformOwner, isDiagramPage, freeformOffset, freeformContentBounds, FREEFORM_HEADER, FREEFORM_PADDING, FREEFORM_SHAPE_SIZES, isBarePicture, isFreeTransform, isTopicFreeTransform, freeTransformStyle, type FreeformShape } from "../core/freeform";
import { looksLikeDrawio, parseDrawio, pictureBlob, type DrawioDiagram } from "../core/drawio";
import { diagramPrompt } from "../core/diagramPrompt";
import { chartNoteIds, chartNoteRoot, chartSlotNote, freeformNote } from "../core/chartNotes";
import { chartPlaceholderFile } from "./chartPlaceholder";
import { fetchImageAsFile, resolveFetcher, type FetchFn } from "./externalImage";
import { resolveWebItem, webCaption, type WebItem } from "./webSearch";
/**
 * EditorStore — the editor interaction layer.
 *
 * Owns all editor state (documents, selection, camera, editing, drop target,
 * UI flags) and exposes commands. Every mutation that touches the document
 * goes through the operation system + history, so undo/redo and (later) the
 * collaboration layer get a single consistent stream of ops.
 *
 * The store is framework-free: React subscribes via useSyncExternalStore.
 */
import { topicClipboardHtml, topicClipboardFromHtml, type TopicClipboard } from "./topicClipboard";
import { guessCodeLang } from "../core/codeHighlight";
import type { ShapeTemplate } from "./shapeLibrary";
import { addRecentColor } from "./recentColors";
import { quizClipText } from "./quizPrompts";
import { studyChildren, studyOutline, studyRoots } from "../core/studyOutline";
import { flashcardsClipText } from "./flashcardPrompts";
import { DocumentModel, nowIso, uid } from "../core/doc";
import { History } from "../core/history";
import { applyOp, applyWithInverse, makeOp, nodeImageIds, slotKey, type Op } from "../core/ops";
import { validateSheet } from "../core/validate";
import { trace } from "../dev/trace";
import { INK_DEFAULT_WIDTH, INK_MARK_COLOR, INK_MARK_WIDTH, inkBounds, inkStrokes } from "../core/ink";
import { sideImages, withSides } from "../core/sideImages";
import { canInkTopic } from "../core/freeform";
import type { SideImage } from "../core/types";
import { canHaveSideImages, connectorCovers, defaultSideWidth, SIDE_IMAGE_MAX, SIDE_IMAGE_MIN, sideOutsets } from "../layout/sideImages";
import type { InkStroke } from "../core/types";
import { Machine, registerInspectable } from "./machine";
import { LongOps, SAVE_FLOW_TABLE, saveRerunAllowed, selectionFields, selectionTargetOf, type LongOpKind, type LongOpView, type SaveFlow, type SaveOutcome, type SelectionTarget } from "./editorMachines";
import { FONT_DEFAULTS_VERSION, SCHEMA_VERSION, TOPIC_FONT_SIZE, TOPIC_FONT_WEIGHT, type AttachmentInfo, type FlashcardDeck, type FlashcardRating, type GalleryItem, type Group, type ImageSlot, type MindNode, type NodeType, type Position, type QuizInfo, type RelAnchor, type Relationship, type RnodeDocument, type Sheet, type Style, type Summary, type TaskInfo, type TextRun } from "../core/types";
import { parseQuiz, quizTopicOutline, type QuizSeed } from "../core/quiz";
import { parseFlashcards, type FlashcardSeed } from "../core/flashcards";
import { parseAiTree, topicKey, type AiTreeNode } from "../core/aiTree";
import { aiExpandClipText } from "./aiTreePrompts";
import { isEmptyRuns, nodeRuns, normalizeRuns, plainToRuns, runsEqual, runsToPlain, trimRuns } from "../core/text";
import { imageResolver, applyLayout, layoutSheet, LEVEL_GAP, LEVEL_GAP_ROOT, SIBLING_GAP, SIBLING_GAP_ROOT } from "../layout/mindmap";
import { groupBoxes, type Box } from "../layout/groups";
import { insertTiles, moveTile, neighborTile, removeTile, resetTile, withoutTile } from "../layout/masonry";
import { CHART_COLS, CHART_MAX_SIDE, CHART_ROWS, createCanvasTextMeasurer, fixedBoxWidthFor, galleryExtent, isFixedShapeBox, measureNode, MAX_IMAGE_W, MIN_TOPIC_W, minTopicWidth, type TextMeasurer } from "../layout/measure";
import { centerOn, fitBounds, panBy, screenToWorld, zoomAt, type Camera } from "../render/viewport";
import { asGridPattern, asThemeName, isThemeDependentColor, THEME_ORDER, THEMES, type GridPattern, type ThemeName } from "../render/theme";
import type { DropIndicator } from "../render/renderer";
import { DocumentLoadError, documentLoadErrorLabel, LocalStorageAdapter, readForOverwrite, TauriStorageAdapter, type StorageAdapter } from "../persist/storage";
import { collectOrphans, ensureStoragePersistent, getAssetStore, getStorageEstimate, referencedAssetIds, TauriAssetStore, type AssetStore, type AssetBlob, type AssetLevel, type AssetMeta } from "../persist/assets";
import { buildRnodeZip, estimateRnodeZip, importRnodeZip, type RnodeZipMode } from "./exportBridge";
import { buildRnodeFile, isSqliteFile, readRnodeFile } from "../persist/rnodeFile";
import type { SqliteFile } from "../persist/sqliteWriter";
import { MemoryLibrary, type DocumentLibrary, type LibraryEntry } from "../persist/library";
import { importImageFile, mimeFromName, validateImageSource, computeLevelDims, LEVEL_LONG_SIDE as IMAGE_LEVEL_LONG_SIDE, type ImportedImage } from "./imageImport";
import { viewSize } from "./view";

declare global {
  interface Window {
    showSaveFilePicker?: (opts?: {
      suggestedName?: string;
      types?: { description?: string; accept: Record<string, string[]> }[];
    }) => Promise<FileSystemFileHandle>;
    showOpenFilePicker?: (opts?: {
      types?: { description?: string; accept: Record<string, string[]> }[];
    }) => Promise<FileSystemFileHandle[]>;
  }
}

/** What to tell the user when a picture could not be written to storage. */
function storeFailure(e: unknown): string {
  const name = (e as { name?: string } | null)?.name;
  if (name === "QuotaExceededError") return "the browser's storage is full";
  return `the picture could not be stored (${e instanceof Error ? e.message || e.name : String(e)})`;
}

/** Human-readable size for the pre-export estimate toast. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The starting caption for a gallery cell: the file's name, whole — extension
 * and separators included ("wonder-woman_01.png").
 *
 * This used to tidy the name into a title ("wonder woman 01"). It stopped,
 * because what a caption is actually for in a grid is telling two similar
 * pictures apart, and the tidying deleted exactly the part that does it:
 * "-v2" against "-v3", ".png" against ".jpg". A guess that drops the
 * distinguishing half is worse than no guess at all.
 *
 * Still a guess, and still openly one — a plain string in an editable field,
 * not a derived value that would fight the user. A cell whose caption is
 * cleared stays cleared: the only thing that ever re-derives this is the
 * Inspector's "Use file names" button, which asks by being a button.
 */
function captionFromFileName(name?: string): string | undefined {
  const stem = (name ?? "").trim();
  return stem === "" ? undefined : stem;
}

/**
 * The starting title for a chart slot. Unlike a gallery caption it drops the
 * extension: a chart title names the WORK ("blame!"), and the cover's file
 * format is noise there. A picture pasted from the clipboard arrives under a
 * made-up name ("pasted-image", "image.png") that names nothing, so it starts
 * untitled.
 */
function chartCaptionFromFileName(name?: string): string | undefined {
  const raw = (name ?? "").trim();
  if (raw === "" || /^(pasted-image|image)(\.\w+)?$/i.test(raw)) return undefined;
  const stem = raw.replace(/\.[a-z0-9]{2,5}$/i, "").trim();
  return stem === "" ? undefined : stem;
}

export type PortableFormat = "json" | "zip" | "rnode";

/**
 * Storage key of the picked file handle for a document+format pair. The
 * portable format of a document CHANGES when images appear or disappear
 * (save switches between .rnode.json and .rnode.zip): a key on the docId
 * alone would silently write zip bytes into the user's .json file. One
 * handle per format means removing the images later goes back to the
 * original file, and the format switch merely re-asks where to save.
 */
export function portableFileKey(docId: string, format: PortableFormat): string {
  return `r-node.file-handle.${docId}:${format}`;
}

/**
 * Filesystem-safe base name for a document title. The name typed in the GUI
 * is the name of the real file (desktop .rnode and the portable saves): the
 * save dialog is pre-filled with it and a later rename renames the file.
 */
export function docFileBaseName(title: string): string {
  // Only the characters the filesystem actually refuses are removed. The rule
  // used to replace everything outside [\w-], which turned "Mappa tesi" into
  // "Mappa_tesi" — harmless while the file name was write-only, corrosive now
  // that the GUI title and the file name are bound: the mangled form came back
  // as the title on the next open, and every cycle degraded it further.
  const base = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, ""); // Windows silently drops trailing dots and spaces
  // CON, PRN, AUX… are device names on Windows: a file cannot be called that.
  if (!base || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) return "Untitled map";
  return base.slice(0, 120); // leave room for the directory and ".rnode"
}

/** The title a `.rnode` path carries: "C:\maps\Mappa tesi.rnode" → "Mappa tesi". */
export function titleFromDocPath(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  return name.replace(/\.rnode$/i, "").trim() || "Untitled map";
}

/** Directory of a file path (with trailing separator), or "" when none. */
function pathDirname(p: string): string {
  const i = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  return i < 0 ? "" : p.slice(0, i + 1);
}

/**
 * Validate/sanitize titleRuns coming from an imported document: every field of
 * `TextRun` that survives type-checking is kept; anything malformed is dropped.
 * Falls back to a single plain run of `title` when no valid runs are present.
 *
 * The three BLOCK-level fields matter as much as the inline ones, and are the
 * easy ones to forget: `fontSize` is a heading, `paraGap` is a paragraph
 * boundary (§3 rule 4 — it opens a block even without a `\n`) and `listIndent`
 * is a bullet depth. Dropping them does not merely lose formatting: with the
 * boundaries gone `normalizeRuns` sees the neighbouring runs as identically
 * formatted and MERGES them, so two blocks silently become one. Nothing
 * downstream notices, because I5 compares plain text and the plain text is
 * unchanged — which is exactly why this has to be right here.
 *
 * Every open path reaches this: `.rnode.json`, `.rnode.zip` and `openDesktop`,
 * which reads the document out of its own `.rnode` file.
 */
function sanitizeTitleRuns(raw: unknown): TextRun[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const runs: TextRun[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const text = typeof (r as { text?: unknown }).text === "string" ? (r as { text: string }).text : "";
    if (text.length === 0) continue;
    const run: TextRun = { text };
    if ((r as { bold?: unknown }).bold === true) run.bold = true;
    if ((r as { italic?: unknown }).italic === true) run.italic = true;
    if ((r as { underline?: unknown }).underline === true) run.underline = true;
    const color = (r as { color?: unknown }).color;
    // A theme's own text colour is a leaked paste, not a choice (see
    // isThemeDependentColor): dropping it heals maps saved with one.
    if (typeof color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(color) && !isThemeDependentColor(color)) run.color = color;
    // A size the layout can divide by: NaN, Infinity or anything <= 0 would
    // propagate through the line box into every measurement downstream.
    const fontSize = (r as { fontSize?: unknown }).fontSize;
    if (typeof fontSize === "number" && Number.isFinite(fontSize) && fontSize > 0) run.fontSize = fontSize;
    if ((r as { paraGap?: unknown }).paraGap === true) run.paraGap = true;
    // Whole levels, capped at 8 — the same depth ceiling pasteSanitizer clamps
    // both its list paths to, so an imported list cannot out-nest a pasted one.
    const listIndent = (r as { listIndent?: unknown }).listIndent;
    if (typeof listIndent === "number" && Number.isFinite(listIndent) && listIndent > 0) {
      run.listIndent = Math.min(8, Math.floor(listIndent));
    }
    runs.push(run);
  }
  if (runs.length === 0) return undefined;
  return normalizeRuns(runs);
}

function makeQuizInfo(seed: QuizSeed): QuizInfo {
  const quiz: QuizInfo = { id: uid("quiz"), questions: seed.questions };
  if (seed.name) quiz.name = seed.name;
  return quiz;
}

function makeFlashcardDeck(seed: FlashcardSeed): FlashcardDeck {
  const deck: FlashcardDeck = { id: uid("cards"), cards: seed.cards };
  if (seed.name) deck.name = seed.name;
  return deck;
}

function scoredQuizzes(quizzes: QuizInfo[] | undefined, quizId: string, answers: number | readonly number[]): QuizInfo[] | null {
  if (!quizzes) return null;
  const idx = quizzes.findIndex((q) => q.id === quizId);
  if (idx < 0) return null;
  const quiz = quizzes[idx];
  const total = quiz.questions.length;
  if (typeof answers !== "number" && (answers.length !== total || answers.some((a) => !Number.isInteger(a) || a < 0 || a > 3))) return null;
  const correct = typeof answers === "number" ? answers : answers.filter((answer, i) => answer === quiz.questions[i].correct).length;
  if (!Number.isFinite(correct)) return null;
  const clamped = Math.max(0, Math.min(correct, total));
  const prev = quiz.score;
  const score = {
    last: clamped,
    best: Math.max(prev?.best ?? 0, clamped),
    attempts: (prev?.attempts ?? 0) + 1,
  };
  return quizzes.map((q, i) => {
    if (i !== idx) return q;
    const next = { ...q, score, lastAnswers: typeof answers === "number" ? undefined : [...answers] };
    if (next.lastAnswers === undefined) delete next.lastAnswers;
    return next;
  });
}

function ratedDecks(decks: FlashcardDeck[] | undefined, deckId: string, cardIndex: number, rating: FlashcardRating): FlashcardDeck[] | null {
  const deck = decks?.find((d) => d.id === deckId);
  if (!decks || !deck || !deck.cards[cardIndex] || deck.cards[cardIndex].rating === rating) return null;
  const cards = deck.cards.map((card, i) => (i === cardIndex ? { ...card, rating } : card));
  return decks.map((d) => (d.id === deckId ? { ...d, cards } : d));
}

export type NavDir = "up" | "down" | "left" | "right";

/** What a left press does on the map. "ink" writes on topics and freeform canvases. */
export type EditorMode = "select" | "pan" | "ink";

export interface InkSettings {
  tool: "pen" | "marker" | "eraser";
  /** Null follows the theme's text colour. */
  color: string | null;
  width: number;
  /** The highlighter keeps a colour and width of its own. */
  markColor: string;
  markWidth: number;
}

export interface EditorState {
  /** The ONE open document (a one-element list: everything else lives in the
   *  library and is loaded only when opened). */
  docs: RnodeDocument[];
  /** Every known document, the open one included: what the sidebar lists. */
  library: LibraryEntry[];
  activeDocId: string;
  selection: string[];
  camera: Camera;
  editingId: string | null;
  drop: DropIndicator | null;
  hoverId: string | null;
  showPalette: boolean;
  showOutliner: boolean;
  /** The Web search panel (albums, films, books, Wikipedia) — see webSearch.ts. */
  showWebSearch: boolean;
  showInspector: boolean;
  showSidebar: boolean;
  search: string;
  searchResults: string[];
  searchIndex: number;
  /** Whether the in-map search bar is open (Ctrl+F). */
  searchOpen: boolean;
  /** The quiz window that is open — the topic or group and the quiz id within it —
   *  or null. Opened from the right-click menu; never drawn on the canvas. */
  quizOpen: { nodeId: string; quizId: string } | { groupId: string; quizId: string } | null;
  /** The "Diagram from AI" window: the canvas (or topic) the diagram goes into. */
  aiDiagramOpen: { nodeId: string } | null;
  /** The flashcard window that is open — the topic or group and the deck id — or null. */
  flashcardsOpen: { nodeId: string; deckId: string } | { groupId: string; deckId: string } | null;
  /** Initial content for the inline editor: set by type-to-edit / paste-to-edit. */
  pendingInsert: string | null;
  sync: "saved" | "dirty";
  message: string | null;
  canUndo: boolean;
  canRedo: boolean;
  docTitle: string;
  theme: ThemeName;
  background?: string;
  grid?: GridPattern;
  structureType: string;
  mode: EditorMode;
  /** The pen's settings: session-wide, not saved with a document. */
  ink: InkSettings;
  /** The freeform canvas whose note is on screen (Show notes), or null. */
  shownCanvasNote: string | null;
  relFrom: string | null;
  /** Selected overlay object: a relationship, group or summary (not a node). */
  relSel: string | null;
  groupSel: string | null;
  summarySel: string | null;
  /** "Show links" is on: every link (Group.link) is drawn, not only those
   *  of the selected topics. A view setting, not saved with the document. */
  showLinks: boolean;
  /** The node whose IMAGE is selected (image selection is exclusive: the
   *  node itself is not in `selection` then). Null = no image selected. */
  imageSel: string | null;
  /** Which slot of the selected image was clicked ("top" by default). */
  imageSlot: ImageSlot | null;
  /**
   * The selected CELL of a gallery topic (T25) — what Delete removes and what
   * the arrow keys walk. Null = no cell selected.
   *
   * Unlike `imageSel`, this is NOT exclusive with node selection: the topic
   * stays selected alongside it. A cell's caption is edited in the Inspector's
   * gallery list, and that list only exists for a selected topic, so an
   * exclusive cell selection would close the panel the selection exists to
   * reach. It is cleared wherever `imageSel` is, though — a cell selection
   * that outlived its topic's would let Delete cut a picture out of a grid
   * nobody is looking at.
   */
  gallerySel: { nodeId: string; index: number } | null;
  /** The selected picture on a topic's border. Exclusive, like `imageSel`. */
  sideSel: { nodeId: string; index: number } | null;
  /** Heavy operation in flight (a save with images, which builds the
   *  .rnode.zip). The status bar shows a progress bar with a cancel button;
   *  null = nothing heavy running. progress is 0..1, null = indeterminate. */
  op: LongOpView | null;
}

/** Phone-sized viewport (matches the max-width breakpoint in styles.css). */
function isNarrowScreen(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(max-width: 700px)").matches;
}

/** Diagram tree layout: gap between levels and between siblings. */
/** Long text gets a reading width (fittedTextWidth): from this many
 *  characters, aiming at a landscape box (h ≤ FIT_ASPECT·w), FIT_STEP px at
 *  a time, never wider than FIT_MAX_W. */
const FIT_MIN_CHARS = 120;
const FIT_ASPECT = 0.75;
const FIT_STEP = 20;
const FIT_MAX_W = 640;
const DIAGRAM_LEVEL = 60;
const DIAGRAM_SIBLING = 30;
/** One draw.io page (A4 at 96 dpi), as the renderer's DIAGRAM_PAGE. */
const DIAGRAM_PAGE_SIZE = { w: 827, h: 1169 };

/** Two styles with the same values (shallow; nested values compared as JSON). */
function sameStyle(a: Style, b: Style): boolean {
  if (a === b) return true;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => JSON.stringify((a as Record<string, unknown>)[k]) === JSON.stringify((b as Record<string, unknown>)[k]));
}

/** The picture a payload carries when it is a copied picture (a slot image
 *  or gallery cell, wrapped by copySelection as one "clipboard-image" node). */
function clipboardPicture(payload: TopicClipboard): string | null {
  const roots = payload.rootIds ?? [payload.rootId];
  if (roots.length !== 1 || roots[0] !== "clipboard-image" || payload.nodes.length !== 1) return null;
  const n = payload.nodes[0];
  return n.childrenIds.length === 0 && typeof n.style?.image === "string" ? n.style.image : null;
}

export class EditorStore {
  private state: EditorState;
  private snap: EditorState;
  private listeners = new Set<() => void>();
  private model: DocumentModel;
  private history = new History();
  private adapter: StorageAdapter;
  /** The heavy operations in flight; `state.op` shows the newest. */
  private longOps = new LongOps();
  /**
   * File System Access handles (per document) so later saves silently
   * OVERWRITE the .rnode.json the user picked instead of re-downloading.
   * Handles are persisted in IndexedDB to survive reloads.
   */
  /**
   * Sanitized document title when the current desktop root was established
   * (open or save-as). A rename in the GUI changes the title; on save the
   * REAL file is renamed to match ONLY when the title moved away from this
   * baseline — a file opened with a different internal title is never
   * silently renamed on the first save. Null = no desktop root yet.
   */
  private fileHandles = new Map<string, FileSystemFileHandle>();
  /**
   * File path of every open document that has one (desktop .rnode files,
   * keyed by documentId). The storage adapter holds ONE current file; this
   * map is the memory of which file belongs to which document, so switching
   * documents moves the adapter to the right file and Ctrl+S can never write
   * one document into another document's file. Documents with no entry yet
   * (new, duplicated, imported from a portable file) have no file: their
   * first save is a "Save as…".
   */
  private docFilePaths = new Map<string, string>();
  /**
   * Unsaved changes, per document. `editRev` counts the changes made to a
   * document; `savedRev` holds the count a save actually wrote. The two
   * differ exactly when the document has changes that are not on disk.
   *
   * A single "dirty" flag for the whole app was not enough: switching
   * documents reset it to "saved", so an edited map read as saved once you
   * came back to it, and an edit made while a save was writing was marked
   * saved although the write had already taken the older content.
   */
  private editRev = new Map<string, number>();
  private savedRev = new Map<string, number>();
  /**
   * Web: a change to the SET of documents (one deleted) that browser storage
   * does not hold yet. Per-document counters cannot express it — the deleted
   * document has none left — so the close guard never asked and the map came
   * back on reload.
   */
  private workspaceDirty = false;
  /** Stored documents that failed the open check at startup (see storedDocs). */
  private unopenable: RnodeDocument[] = [];
  /** The documents that are not open (see persist/library.ts). */
  private library: DocumentLibrary;
  /** Set when the last import was declined to protect unsaved changes. */
  private importDeclined = false;
  private layoutTimer: ReturnType<typeof setTimeout> | null = null;
  private msgTimer: ReturnType<typeof setTimeout> | null = null;
  /** Incrementally-maintained Tab-tree index for the active diagram page. */
  private diagramTreeIdx: {
    sheet: Sheet;
    pageId: string;
    children: Map<string, string[]>;
    parent: Map<string, string>;
    inTree: Set<string>;
  } | null = null;
  /** Incrementally-maintained child bounding boxes for fitDiagramPage. */
  private diagramBoundsCache: {
    sheet: Sheet;
    pageId: string;
    boxes: Map<string, { minX: number; minY: number; maxX: number; maxY: number }>;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  } | null = null;
  /**
   * One-position save queue (T21-B): a save is in flight, and a request
   * arrived while it was running. The request is NEVER dropped — dropping it
   * would report "Saved" while the disk holds a stale version — instead the
   * save is re-run once when the current one finishes, with the content that
   * exists at that moment.
   */
  private saveFlow = new Machine<SaveFlow>("saveFlow", { kind: "idle" }, SAVE_FLOW_TABLE);
  /** Assets that could not be copied into the current file by the last save
   *  (adoptFile skips referenced-but-absent assets); the final toast reports
   *  the number instead of staying silent (T21-C). */
  private lastSaveSkipped = 0;
  /**
   * Live rich-text draft of the inline editor (TextRun[]), kept in sync by
   * the Lexical overlay on every change. The canvas pointer handler runs
   * BEFORE the editor blur, so selection changes commit the draft instead of
   * losing it. While editing, the node's title/titleRuns mirror this draft so
   * the layout engine measures the topic at its live size (30ms debounce).
   */
  private editingDraftRuns: TextRun[] | null = null;
  /**
   * The node's committed title/titleRuns when editing started — used as the
   * `prev` of the final setTitle op (undo restores exactly this) and to
   * restore the node when the edit is cancelled (Escape).
   */
  private editOriginal: { title: string; titleRuns?: TextRun[] } | null = null;
  /**
   * Canvas resize drag (Xmind-style handles on the selected node's edges).
   * setResizeDraft mutates the node's width (and, for a left-edge drag, its
   * position.x with a transient manual flag) ephemerally — no op, no history
   * — so the layout re-wraps the text live during the drag. commitResize
   * emits ONE batch op (setStyle + optional setPosition), so undo restores
   * the exact pre-drag state.
   */
  private resizeState: { nodeId: string; original: Style; origPos: Position } | null = null;
  private copiedElements: { payload: string; plain: string; assets: Promise<Array<{ meta: AssetMeta; levels: Record<AssetLevel, AssetBlob> }>> } | null = null;
  private clipboardPasteCount = 0;
  private pendingPastes = new Set<ReturnType<typeof setTimeout>>();

  private imageResizeState: { nodeId: string; original: Style } | null = null;
  /** The pointer over the canvas (screen px + canvas size), or null when it left. No notify: it only places pastes. */
  private pointerScreen: { x: number; y: number; w: number; h: number } | null = null;
  /** Canvas-backed measurer: layout and renderer agree on every topic size. */
  private measurer: TextMeasurer = createCanvasTextMeasurer();

  constructor(adapter: StorageAdapter = new LocalStorageAdapter()) {
    this.adapter = adapter;
    this.library = adapter.library ?? new MemoryLibrary();
    this.model = new DocumentModel(DocumentModel.sample());
    this.state = this.makeState();
    this.snap = this.state;
    this.uiSnap = this.state;
    this.normalizeBranchColors(this.model.sheet);
    this.dropGroupPlaceholders(this.model.sheet);
    registerInspectable(this.saveFlow);
    registerInspectable(this.longOps);
    registerInspectable({
      name: "interaction",
      inspect: () => ({
        target: selectionTargetOf(this.state),
        editingId: this.state.editingId,
        hasDraft: this.editingDraftRuns !== null,
        relFrom: this.state.relFrom,
        mode: this.state.mode,
      }),
    });
  }

  // -------------------------------------------------------------------------
  // React binding
  // -------------------------------------------------------------------------

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };

  getSnapshot = (): EditorState => this.snap;

  /**
   * The snapshot for the app CHROME (App and everything it renders): the same
   * as `getSnapshot`, except that pure view moves — pan, zoom, hover — do not
   * give it a new identity. Those used to re-render the whole React tree on
   * every wheel step (5–10 ms at 5k topics) for nothing: only the canvas, the
   * zoom readouts and the overlays that subscribe with `getSnapshot` follow
   * the camera. Children such as the Inspector read `getSnapshot()` during
   * render without subscribing and rely on App re-rendering — still true for
   * every notify() that is not a view move.
   */
  getUiSnapshot = (): EditorState => this.uiSnap;
  private uiSnap!: EditorState;

  get doc(): DocumentModel {
    return this.model;
  }

  get sheet(): Sheet {
    return this.model.sheet;
  }

  private makeState(): EditorState {
    const d = this.model.doc;
    return {
      docs: [d],
      library: [{ documentId: d.documentId, title: d.title, updatedAt: d.updatedAt, archived: d.archived ? true : undefined }],
      activeDocId: d.documentId,
      selection: [],
      camera: { x: 0, y: 0, scale: 1 },
      editingId: null,
      drop: null,
      hoverId: null,
      showPalette: false,
      showOutliner: false,
      showWebSearch: false,
      // A phone has no room beside the map: both panels start closed there
      // (the top bar still toggles them).
      showInspector: !isNarrowScreen(),
      showSidebar: !isNarrowScreen(),
      search: "",
      searchResults: [],
      searchIndex: 0,
      searchOpen: false,
      quizOpen: null,
      aiDiagramOpen: null,
      flashcardsOpen: null,
      pendingInsert: null,
      sync: "saved",
      message: null,
      canUndo: false,
      canRedo: false,
      docTitle: d.title,
      theme: asThemeName(d.settings?.theme),
      background: d.settings?.background,
      grid: d.settings?.grid,
      structureType: d.sheets[0].structure.structureType,
      mode: "select",
      ink: { tool: "pen", color: null, width: INK_DEFAULT_WIDTH, markColor: INK_MARK_COLOR, markWidth: INK_MARK_WIDTH },
      shownCanvasNote: null,
      relFrom: null,
      relSel: null,
      groupSel: null,
      summarySel: null,
      showLinks: false,
      imageSel: null,
      imageSlot: null,
      gallerySel: null,
      sideSel: null,
      op: null,
    };
  }

  /**
   * Bumped on every notification, i.e. on every change the user could see.
   *
   * The renderer needs a signal for "the geometry may have moved" and cannot
   * derive one: nodes are MUTATED IN PLACE (applyLayout writes positions into
   * the same objects, applyDraftRuns assigns onto the same node), so neither
   * the sheet's identity nor a node's identity changes when its box does. Any
   * cache keyed on those would serve stale positions forever.
   *
   * Everything that moves a box ends in notify(), because otherwise nothing
   * would repaint — which is exactly what makes this a sound invalidation key.
   */
  private rev = 0;

  get revision(): number {
    return this.rev;
  }

  private notify(geometry = true): void {
    // `geometry: false` for changes no box depends on (a toast): bumping the
    // revision there invalidated the renderer's placement cache and re-measured
    // the whole sheet for a message in the corner.
    if (geometry) this.rev++;
    const d = this.model.doc;
    this.state = {
      ...this.state,
      docs: this.state.docs,
      canUndo: this.history.canUndo,
      canRedo: this.history.canRedo,
      docTitle: d.title,
      theme: asThemeName(d.settings?.theme),
      background: d.settings?.background,
      grid: d.settings?.grid,
      structureType: d.sheets[0].structure.structureType,
    };
    this.snap = { ...this.state, selection: [...this.state.selection], searchResults: [...this.state.searchResults] };
    this.uiSnap = this.snap;
    for (const l of this.listeners) l();
  }

  /**
   * notify() for a change that moves the VIEW only (camera, hover): no box
   * moved, so the revision stays put — the renderer's placement cache is keyed
   * on it, and bumping it on every pan step re-placed (and re-measured) the
   * whole sheet per frame — and the chrome snapshot keeps its identity.
   */
  private notifyView(): void {
    this.snap = { ...this.snap, camera: this.state.camera, hoverId: this.state.hoverId };
    for (const l of this.listeners) l();
  }

  toast(msg: string): void {
    this.state.message = msg;
    this.notify(false);
    if (this.msgTimer) clearTimeout(this.msgTimer);
    this.msgTimer = setTimeout(() => {
      this.state.message = null;
      this.notify(false);
    }, Math.max(2200, msg.length * 60)); // long ones need time to be read
  }

  // -------------------------------------------------------------------------
  // Heavy-operation feedback (progress bar + cancel in the status bar)
  // -------------------------------------------------------------------------

  /** Start a heavy operation and show its progress. One already running keeps
   *  running; the bar returns to it when this one ends. */
  private beginLongOp(label: string, cancellable: boolean, kind: LongOpKind = "save"): AbortSignal {
    const signal = this.longOps.begin(kind, label, cancellable);
    this.state.op = this.longOps.current;
    // Tracer 2.0: a heavy operation IS a state transaction — begin/end marks
    // bracket it so a capture shows the whole transaction, not its pieces.
    trace.mark("state", "state:transaction", { op: "begin", label });
    this.notify();
    return signal;
  }

  /**
   * Show the busy bar for work driven from the VIEW (the SVG export lives
   * there, because it needs the renderer's palettes and measurer).
   * Indeterminate: the export is one synchronous pass plus the image reads, so
   * there is no honest fraction to show — a bar that invented one would be
   * worse than a bar that admits it does not know.
   */
  beginExport(label: string): void {
    this.beginLongOp(label, false, "export");
    this.setOpProgress(label, null, "export");
  }

  endExport(): void {
    this.endLongOp("export");
  }

  private setOpProgress(label: string, progress: number | null, kind: LongOpKind = "save"): void {
    if (!this.longOps.update(kind, label, progress)) return;
    this.state.op = this.longOps.current;
    this.notify();
  }

  private endLongOp(kind: LongOpKind = "save"): void {
    this.longOps.end(kind);
    this.state.op = this.longOps.current;
    trace.mark("state", "state:transaction", { op: "end" });
    this.notify();
  }

  /** Cancel the operation the status bar is showing. It rejects with an
   *  AbortError and reports "Save cancelled". */
  cancelLongOp(): void {
    this.longOps.cancelCurrent();
    trace.mark("async", "async:cancel", { what: "long-op" });
  }

  // -------------------------------------------------------------------------
  // Init
  // -------------------------------------------------------------------------

  /**
   * `init`, for the app's entry point: it always resolves, so the UI always
   * mounts. `init` handles the failures it can name; anything else used to
   * reject past the mount and leave a blank window with no way to recover.
   */
  async boot(): Promise<void> {
    try {
      await this.init();
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      trace.error("init:unhandled", why);
      console.error("r-node: startup failed", e);
      // As in init's own recovery: forget the file, or the first save would
      // write the sample map over the document that failed to load.
      if (this.adapter instanceof TauriStorageAdapter) this.adapter.setRoot(null);
      this.docFilePaths.clear();
      const doc = DocumentModel.blankDiagram("Untitled diagram");
      this.model = new DocumentModel(doc);
      this.normalizeBranchColors(this.model.sheet);
      this.dropGroupPlaceholders(this.model.sheet);
      this.state = this.makeState();
      this.centerDiagramCamera(doc);
      this.state.sync = "dirty";
      this.scheduleLayout(false);
      this.toast(`Could not load your document, showing a blank diagram — ${why}`);
    }
  }

  async init(): Promise<void> {
    // A corrupt/unreadable stored document must never blank the app: load the
    // reason, fall back to the sample map, and tell the user WHY instead of a
    // bare "cannot open the document".
    let docs: RnodeDocument[] = [];
    let initError: string | null = null;
    // Desktop: the scratch file holds images of maps that were never saved,
    // and those maps do not survive a restart — clear it before anything uses
    // it, or it only ever grows.
    if (this.adapter instanceof TauriStorageAdapter && typeof window !== "undefined" && window.__TAURI__) {
      await window.__TAURI__.core.invoke("clear_scratch").catch((e: unknown) => trace.error("init:scratch", String(e)));
    }
    // Desktop: the adapter restored the path of the file open last session, so
    // the asset store must be pointed at it BEFORE anything reads an image.
    // Both roots always move together — that pairing is the T19 trap.
    if (this.adapter instanceof TauriStorageAdapter && this.adapter.currentPath) {
      const assetStore = getAssetStore();
      if (assetStore instanceof TauriAssetStore) assetStore.setRoot(this.adapter.currentPath);
    }
    try {
      docs = await this.adapter.load();
    } catch (e) {
      const err = e instanceof DocumentLoadError ? e : new DocumentLoadError("sqlite", e instanceof Error ? e.message : String(e));
      trace.error(`init:${err.kind}`, err.message);
      initError = documentLoadErrorLabel(err.kind);
      // The remembered file is gone or unreadable (moved, deleted, on an
      // unplugged drive). Forget it: leaving the pointer would make the next
      // save recreate an empty document at a path the user no longer has.
      if (this.adapter instanceof TauriStorageAdapter) this.adapter.setRoot(null);
    }
    // Startup goes through the SAME door as File → Open: the sanitizer and the
    // topology check. It used to check only that `sheets` was an array, so a
    // stored document with a cycle opened at startup and hung the first walk,
    // while the same file was refused by Open.
    //
    // A document that cannot open is NOT dropped: it is kept aside and written
    // back on every save of the browser storage, so a failed check never turns
    // into a deleted map.
    const openable: RnodeDocument[] = [];
    this.unopenable = [];
    for (const d of docs) {
      const clean = this.validateImportedDoc(d);
      if (clean) openable.push(clean);
      else this.unopenable.push(d);
    }
    if (this.unopenable.length > 0) {
      trace.error("init:incompatible-schema", `${this.unopenable.length} stored document(s) cannot be opened`);
      initError ??= `${documentLoadErrorLabel("incompatible-schema")} — ${this.unopenable.length} kept untouched`;
    }
    docs = openable;
    // ONE document is open. An adapter that still hands over several (the old
    // single-key store, the tests) has the others parked in the library: they
    // are listed, and loaded only when opened.
    for (const d of docs.slice(1)) await this.library.put(d);
    docs = docs.slice(0, 1);
    if (docs.length > 0) {
      this.model = new DocumentModel(docs[0]);
      // The restored document keeps its file for the whole session: switching
      // away and back must bring the adapter to THIS file, not wherever the
      // last open/save left it.
      if (this.adapter instanceof TauriStorageAdapter && this.adapter.currentPath) {
        this.docFilePaths.set(docs[0].documentId, this.adapter.currentPath);
      }
    } else {
      // First run: start in diagram mode. Nothing is persisted until the
      // user presses Save / Ctrl+S — the blank diagram acts as an in-memory draft.
      this.model = new DocumentModel(DocumentModel.blankDiagram("Untitled diagram"));
      trace.mark("err", "err:recovery", { what: "init", reason: "first-run" });
    }
    this.normalizeBranchColors(this.model.sheet);
    this.dropGroupPlaceholders(this.model.sheet);
    this.state = this.makeState();
    if (docs.length === 0) this.state.sync = "dirty";
    const stored = await this.refreshLibrary();
    // Changes parked in the browser library but never written to the file
    // are still unsaved after a restart (read from the STORED entry: the
    // list now shows the open map as this session sees it).
    if (stored.find((e) => e.documentId === this.model.doc.documentId)?.unsaved) {
      this.markDirty(this.model.doc.documentId);
      this.upsertEntry(this.activeEntry());
    }
    // The file name is the document's name (the user's choice). Adopting it
    // here is what makes the title in the GUI and the name on disk the same
    // thing across a restart, instead of two values that drift apart.
    if (docs.length > 0 && this.adapter instanceof TauriStorageAdapter && this.adapter.currentPath) {
      this.adoptFileTitle(this.adapter.currentPath);
    }
    if (initError) this.toast(`Could not open the saved document — ${initError}`);
    // Loading a document must respect positions explicitly placed by the
    // user. Forced layout is reserved for the explicit "Auto layout" command.
    this.scheduleLayout(false);
    if (this.model.sheet.structure.structureType === "diagram") this.centerDiagramCamera(this.model.doc);
    else this.focusRoot();
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Op execution
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Unsaved-change tracking (per document)
  // -------------------------------------------------------------------------

  private revOf(id: string): number {
    return this.editRev.get(id) ?? 0;
  }

  private isDocDirty(id: string): boolean {
    return this.revOf(id) !== (this.savedRev.get(id) ?? 0);
  }

  /** Record a change to document `id` (default: the active one). */
  private markDirty(id: string = this.state.activeDocId): void {
    this.editRev.set(id, this.revOf(id) + 1);
    this.refreshSync();
  }

  /** A save wrote document `id` as it was at change count `rev`. Changes
   *  made after that count stay unsaved. */
  private markSaved(id: string, rev: number): void {
    this.savedRev.set(id, rev);
  }

  /** The status indicator shows the ACTIVE document. */
  private refreshSync(): void {
    this.state.sync = this.workspaceDirty || this.isDocDirty(this.state.activeDocId) ? "dirty" : "saved";
  }

  /** Whether any open document has changes that are not on disk — what the
   *  close guard asks before the window or tab goes away. */
  hasUnsavedChanges(): boolean {
    if (this.workspaceDirty || this.isDocDirty(this.model.doc.documentId)) return true;
    // A parked map with unsaved changes survives the close only in a library
    // that persists (the browser's); a session library loses it.
    if (this.library.persistent) return false;
    for (const id of this.editRev.keys()) if (this.isDocDirty(id)) return true;
    return false;
  }

  /** Apply ops, record them in history, mark dirty, schedule layout. */
  execOps(ops: Op[], opts?: { skipHistory?: boolean }): void {
    if (ops.length === 0) return;
    const t = typeof performance !== "undefined" ? performance.now() : 0;
    ops = [...ops];
    const inverses: Op[][] = [];
    const canvases = new Set<string>();
    const collect = (id: string): void => {
      let node = this.model.node(id);
      const seen = new Set<string>();
      while (node && !seen.has(node.id)) {
        seen.add(node.id);
        if (node.style.freeform) canvases.add(node.id);
        node = node.parentId ? this.model.node(node.parentId) : undefined;
      }
    };
    // Diagram: a shape (or a Tab arrow) about to be deleted leaves a gap in
    // its parent's column. Its tree parent is read NOW, while the arrow still
    // exists, so that tree can be laid out again after the batch.
    const pageId = this.diagramPageId();
    // Every tree arrow INTO a deleted shape counts, wherever its source is
    // (one pass over the arrows, built only when the batch deletes a node).
    let treeParentsOf: Map<string, string[]> | null = null;
    if (pageId && ops.some((op) => op.type === "deleteNode")) {
      treeParentsOf = new Map();
      for (const r of this.sheet.relationships) {
        if (!r.tree) continue;
        const list = treeParentsOf.get(r.toId);
        if (list) list.push(r.fromId);
        else treeParentsOf.set(r.toId, [r.fromId]);
      }
    }
    const lostChildOf = pageId
      ? ops.flatMap((op) =>
        op.type === "deleteNode" ? treeParentsOf?.get(op.id) ?? []
        : op.type === "deleteRelationship" && op.relationship.tree ? [op.relationship.fromId]
        : [])
      : [];
    // Track incremental diagram dirtiness so adoptIntoDiagramPage and
    // fitDiagramPage inspect only touched nodes instead of scanning the page.
    const adoptCandidates = new Set<string>();
    const noPosCandidates = new Set<string>();
    const dirtyBoundsIds = new Set<string>();
    const sizeTouched = new Set<string>();
    let pageBoundsInvalid = false;
    const trackOp = (op: Op): void => {
      if (!pageId) return;
      this.applyOpToDiagramTreeIndex(op);
      switch (op.type) {
        case "createNode":
          if (op.parentId === pageId) {
            dirtyBoundsIds.add(op.id);
            if (!op.style?.freeformPosition) noPosCandidates.add(op.id);
            adoptCandidates.add(op.id);
          } else if (op.parentId) {
            adoptCandidates.add(op.parentId);
          }
          break;
        case "deleteNode":
          if (op.id === pageId) pageBoundsInvalid = true;
          else dirtyBoundsIds.add(op.id);
          break;
        case "moveNode":
          if (op.fromParentId === pageId) dirtyBoundsIds.add(op.id);
          if (op.toParentId === pageId) {
            dirtyBoundsIds.add(op.id);
            noPosCandidates.add(op.id);
            adoptCandidates.add(op.id);
          } else if (op.toParentId) {
            adoptCandidates.add(op.toParentId);
          }
          break;
        case "setTitle":
        case "setCollapsed":
          if (this.sheet.nodes[op.id]?.parentId === pageId) dirtyBoundsIds.add(op.id);
          break;
        case "setStyle":
          if (op.id === pageId) pageBoundsInvalid = true;
          else if (this.sheet.nodes[op.id]?.parentId === pageId) {
            dirtyBoundsIds.add(op.id);
            if (!op.style.freeformPosition) noPosCandidates.add(op.id);
          }
          break;
        case "setPosition":
          if (op.id === pageId) pageBoundsInvalid = true;
          else if (this.sheet.nodes[op.id]?.parentId === pageId) dirtyBoundsIds.add(op.id);
          break;
        default:
          break;
      }
      // Anything else that can change a page shape's size (a picture, an
      // attachment, a task icon, an item inside a container shape...): the
      // page child holding the touched node is measured again.
      const touched = "id" in op ? op.id : "nodeId" in op ? op.nodeId : null;
      if (typeof touched === "string") {
        // A deleted node is gone already: start from the parent it left.
        let cur: MindNode | undefined = this.sheet.nodes[touched]
          ?? ("parentId" in op && typeof op.parentId === "string" ? this.sheet.nodes[op.parentId] : undefined);
        for (let hops = 0; cur && hops < 10000; hops++) {
          if (cur.parentId === pageId) {
            dirtyBoundsIds.add(cur.id);
            // A picture put in / taken out of a shape, or anything changed
            // INSIDE a shape (an item of a container shape...), can resize
            // it: its tree is laid out again (it used to keep its old
            // place and overlap its siblings).
            if (op.type === "setNodeImage" || cur.id !== touched) sizeTouched.add(cur.id);
            break;
          }
          cur = cur.parentId ? this.sheet.nodes[cur.parentId] : undefined;
        }
      }
    };
    // All or nothing. applyOp trusts its ids, so an op naming a missing node
    // throws — and a throw half-way through a batch left the earlier ops
    // applied with no history entry to undo them. Roll back what was applied.
    try {
      for (const op of ops) {
        const id = "id" in op ? op.id : "nodeId" in op ? op.nodeId : null;
        if (id) collect(id);
        inverses.push(applyWithInverse(this.sheet, op));
        trackOp(op);
        if (id) collect(id);
      }
    } catch (e) {
      for (const inv of [...inverses].reverse().flat()) applyOp(this.sheet, inv);
      this.invalidateDiagramCaches();
      trace.error("execOps", `batch rolled back: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    }
    // Inner canvases grow before their enclosing canvas is measured.
    const depth = (id: string): number => {
      let n = this.model.node(id), count = 0;
      const seen = new Set<string>();
      while (n?.parentId && !seen.has(n.id)) { seen.add(n.id); count++; n = this.model.node(n.parentId); }
      return count;
    };
    const apply = (op: Op): void => {
      inverses.push(applyWithInverse(this.sheet, op));
      ops.push(op);
      // A container shape that grows here changes the page's content bounds.
      trackOp(op);
    };
    // A canvas laid out by the map cannot move its own left/top edge, so when
    // it grows that way its content would jump on screen; the camera follows
    // the content instead (measured after the layout, below).
    const follow: { id: string; before: { x: number; y: number }; dx: number; dy: number }[] = [];
    for (const id of [...canvases].sort((a, b) => depth(b) - depth(a))) {
      const node = this.model.node(id);
      if (!node?.style.freeform) continue;
      // A diagram's page has no title band and is sized in whole pages by
      // fitDiagramPage below, not grown here.
      if (isDiagramPage(this.sheet, id)) continue;
      // Content past the left edge or above the title band: the canvas grows on
      // that side. Its items shift right/down by the same amount and the canvas
      // itself moves left/up, so nothing moves in the world.
      const margin = node.style.container ? 0 : FREEFORM_PADDING;
      const resolve = imageResolver(this.sheet);
      const tight = freeformContentBounds(this.sheet, id, (n) => measureNode(n, this.measurer, resolve), true);
      const dx = Number.isFinite(tight.minX) && tight.minX < margin ? Math.ceil(margin - tight.minX) : 0;
      const dy = Number.isFinite(tight.minY) && tight.minY < FREEFORM_HEADER + margin ? Math.ceil(FREEFORM_HEADER + margin - tight.minY) : 0;
      if (dx || dy) {
        node.childrenIds.forEach((childId, index) => {
          const child = this.model.node(childId);
          if (!child) return;
          const at = freeformOffset(child, index);
          apply(makeOp<Op & { type: "setStyle" }>("setStyle", { id: childId, style: { ...child.style, freeformPosition: { x: at.x + dx, y: at.y + dy } }, prev: child.style }));
        });
        const style: Style = { ...node.style, width: (node.style.width ?? 720) + dx, height: (node.style.height ?? 480) + dy };
        if (node.style.ink?.length) style.ink = node.style.ink.map((s) => ({ ...s, path: s.path.map((v, i) => v + (i % 2 ? dy : dx)) }));
        // Bends are measured from the canvas corner, like the items: they
        // shift with them so they stay where they were among the items.
        this.shiftCanvasWaypoints(id, dx, dy, apply);
        if (freeformOwner(this.sheet, id)) {
          const at = freeformOffset(node, this.model.node(node.parentId!)?.childrenIds.indexOf(id) ?? 0);
          style.freeformPosition = { x: at.x - dx, y: at.y - dy };
        } else if (node.position.manual) {
          apply(makeOp<Op & { type: "setPosition" }>("setPosition", { id, x: node.position.x - dx, y: node.position.y - dy, manual: true, prev: { ...node.position } }));
        } else {
          follow.push({ id, before: { x: node.position.x, y: node.position.y }, dx, dy });
        }
        apply(makeOp<Op & { type: "setStyle" }>("setStyle", { id, style, prev: node.style }));
        trace.applied("freeform:grow-left-up", { id, dx, dy, moved: follow.at(-1)?.id === id ? "camera" : "canvas" });
      }
      const grown = this.model.node(id)!;
      const min = this.freeformMinimumSize(id);
      const width = Math.max(grown.style.width ?? 720, min.w);
      const height = Math.max(grown.style.height ?? 480, min.h);
      if (width === grown.style.width && height === grown.style.height) continue;
      apply(makeOp<Op & { type: "setStyle" }>("setStyle", { id, style: { ...grown.style, width, height }, prev: grown.style }));
    }
    // The tree layout runs AFTER the canvases above have grown: a container
    // shape that grew because an item was added inside it must push its Tab
    // siblings apart too (its setStyle is in `ops` by now).
    // Diagram: whatever a command created as the CHILD of a shape (a code
    // topic, a chart, an AI expansion, "New subtopic"...) becomes a shape of
    // the page beside its parent, joined by a Tab arrow; anything put on the
    // page without a place gets the middle of the view. Same history entry.
    // A shape whose text or look changed may have grown (a longer title, a
    // gallery that took pictures, a resize, a bigger font): its tree is laid
    // out again. A move alone (position, pin) is not a change of size.
    // Only a change of the MEASURED size counts: a fill, stroke or opacity
    // change used to relayout the tree and snap hand-placed shapes back.
    const resolveForSize = pageId ? imageResolver(this.sheet) : null;
    const resizedBy = (id: string, style: Style, prev: Style): boolean => {
      const n = this.sheet.nodes[id];
      if (!n || !resolveForSize || n.parentId !== pageId) return false;
      const a = measureNode({ ...n, style }, this.measurer, resolveForSize);
      const b = measureNode({ ...n, style: prev }, this.measurer, resolveForSize);
      return a.w !== b.w || a.h !== b.h;
    };
    // A Tab child has no place of its own, like a mind-map topic: whatever
    // moved it (a group drag, a nudge, an edge resize...), its tree is laid
    // out again and it goes back to its slot in the column.
    const treeIdx = pageId ? this.getDiagramTreeIndex() : null;
    const movedTreeChild = (id: string, style: Style, prev: Style): boolean => {
      if (!treeIdx?.parent.has(id)) return false;
      const a = style.freeformPosition, b = prev.freeformPosition;
      return !!a && (!b || a.x !== b.x || a.y !== b.y);
    };
    const retitled = [
      ...ops.flatMap((op) =>
        op.type === "setTitle" || (op.type === "setStyle" && (resizedBy(op.id, op.style, op.prev) || movedTreeChild(op.id, op.style, op.prev))) ? [op.id]
        // A Tab arrow drawn (a shape dragged onto a new parent): that tree.
        : op.type === "createRelationship" && op.relationship.tree ? [op.relationship.fromId]
        // A Tab arrow reconnected: the tree it left AND the one it joined.
        : op.type === "setRelationship" && (op.relationship.tree || op.prev.tree)
          && (op.relationship.fromId !== op.prev.fromId || op.relationship.toId !== op.prev.toId)
          ? [op.prev.fromId, op.relationship.fromId, op.relationship.toId]
        : []),
      ...lostChildOf.filter((id) => this.sheet.nodes[id]),
      ...sizeTouched,
    ];
    this.adoptIntoDiagramPage((op) => {
      inverses.push(applyWithInverse(this.sheet, op));
      ops.push(op);
      trackOp(op);
      const id = "id" in op ? op.id : null;
      if (id) collect(id);
    }, retitled, adoptCandidates, noPosCandidates);
    // Diagram: the page is exactly the whole pages its shapes cover, on the
    // grid of the first page, which always stays (draw.io: an emptied page
    // goes away).
    if (pageId) this.fitDiagramPage(apply, dirtyBoundsIds, pageBoundsInvalid);
    if (follow.length) {
      applyLayout(this.sheet, false, this.measurer);
      const f = follow[0];
      const after = this.model.node(f.id)?.position;
      if (after) {
        const cam = this.state.camera;
        this.state.camera = { ...cam, x: cam.x + (after.x + f.dx - f.before.x), y: cam.y + (after.y + f.dy - f.before.y) };
      }
    }
    if (!opts?.skipHistory) this.history.push(ops, inverses);
    trace.op(ops.map((o) => o.type).join(","), ops.length, (typeof performance !== "undefined" ? performance.now() : 0) - t);
    // Tracer 2.0 state row: creation vs deletion vs plain mutation, derived
    // from the op types so the contract is kept without naming ops twice.
    const opTypes = ops.map((o) => o.type);
    const stateWhat = opTypes.some((t) => t.startsWith("create"))
      ? "state:created"
      : opTypes.some((t) => t.startsWith("delete"))
        ? "state:deleted"
        : "state:mutated";
    trace.mark("state", stateWhat, { types: opTypes.join(","), count: ops.length });
    // Before touch(), so a corrupt tree fails here instead of reaching the
    // renderer. Zero cost in production (T1).
    if (import.meta.env?.DEV ?? true) validateSheet(this.sheet);
    this.touch();
  }

  undo(): void {
    const ops = this.history.undo();
    if (!ops) return;
    trace.mark("ui", "ui:undo-redo", { action: "undo" });
    // Undo mutates state without execOps, so the tracer marks it explicitly —
    // otherwise the state→persist gap detector would not see it as a change.
    trace.mark("state", "state:mutated", { types: ops.map((o) => o.type).join(","), via: "undo" });
    for (const op of ops) applyWithInverse(this.sheet, op);
    this.invalidateDiagramCaches();
    this.clearSelection();
    if (import.meta.env?.DEV ?? true) validateSheet(this.sheet);
    this.touch();
  }

  redo(): void {
    const ops = this.history.redo();
    if (!ops) return;
    trace.mark("ui", "ui:undo-redo", { action: "redo" });
    trace.mark("state", "state:mutated", { types: ops.map((o) => o.type).join(","), via: "redo" });
    for (const op of ops) applyWithInverse(this.sheet, op);
    this.invalidateDiagramCaches();
    this.clearSelection();
    if (import.meta.env?.DEV ?? true) validateSheet(this.sheet);
    this.touch();
  }

  private touch(): void {
    this.model.doc.updatedAt = nowIso();
    this.scheduleLayout(false);
    this.markDirty(this.model.doc.documentId);
    trace.mark("state", "state:sync", { status: "dirty" });
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Layout (derived data — never in history)
  // -------------------------------------------------------------------------

  /** Run the layout with the tracer around it: start/end marks, the legacy
   *  timing event, and a failure event instead of a silent half-applied tree
   *  (tracer 2.0 layout row: start, end, node-calc, constraint, failure). */
  private applyLayoutTraced(force: boolean, clearManual = false): void {
    // Counted for the trace alone: not worth a pass over the map without it.
    let nodes = 0;
    if (trace.enabled) {
      const all = Object.values(this.sheet.nodes);
      nodes = all.length;
      const manual = all.filter((n) => n.position.manual).length;
      trace.mark("layout", "layout:start", { nodes, manual });
      trace.mark("layout", "layout:node-calc", { nodes });
      trace.mark("layout", "layout:constraint", { force, manual });
    }
    const t = typeof performance !== "undefined" ? performance.now() : 0;
    try {
      applyLayout(this.sheet, force, this.measurer, clearManual);
    } catch (e) {
      trace.mark("layout", "layout:failure", { error: String(e) });
      trace.error("layout", e instanceof Error ? e.message : String(e));
      throw e;
    }
    const ms = (typeof performance !== "undefined" ? performance.now() : 0) - t;
    trace.layout(nodes, ms);
    trace.mark("layout", "layout:end", { nodes, ms });
  }

  private scheduleLayout(force: boolean, clearManual = false): void {
    if (this.layoutTimer) clearTimeout(this.layoutTimer);
    trace.mark("layout", "layout:invalidate", { force });
    this.layoutTimer = setTimeout(() => {
      // The debounce itself is an async:timeout — the layout is derived data
      // recomputed on a timer, and the tracer says which timer fired.
      trace.mark("async", "async:timeout", { what: "layout-debounce" });
      this.applyLayoutTraced(force, clearManual);
      this.notify();
    }, 30);
  }

  /**
   * Apply the pending layout IMMEDIATELY (no 30ms debounce). Used after a
   * structural op (node creation), a committed edit and an image change, so
   * the result appears in its FINAL position on the very first paint — nothing
   * must flash at the provisional spot and jump to its layout slot 30ms later.
   */
  private settleLayoutNow(): void {
    if (this.layoutTimer) {
      clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    // Traced like the debounced path, and for the same reason: now that the
    // common reflows arrive here, an untraced settle leaves a capture full of
    // ops with no layout behind them, and sends the next reader hunting for a
    // reflow that never went missing.
    this.applyLayoutTraced(false);
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Save / Load (manual — the user decides when to persist)
  // -------------------------------------------------------------------------

  /**
   * Save the workspace: persist all docs to the storage adapter AND write the
   * portable .rnode.json. The first save lets the user pick the file location
   * (File System Access API); every later save silently OVERWRITES that same
   * file, so the file on disk is always the current version. Falls back to a
   * plain download (current content) where the API is unavailable.
   */
  async saveNow(): Promise<void> {
    trace.mark("async", "async:promise", { what: "save" });
    // A Ctrl+S pressed while the inline editor is open must save the text the
    // user is typing: commit the draft without closing the editor, so they
    // can keep going. The later blur/Enter commit finds the title up to date.
    this.commitDraftKeepEditing();
    const running = this.saveFlow.state;
    if (running.kind === "saving") {
      // One-position queue, deliberately NOT an early return: the second
      // Ctrl+S arrived after the running save started reading, so the content
      // changed under it. Dropping the request would show "Saved" while the
      // file on disk holds a stale version. Mark the re-run; the running
      // save re-executes exactly once when it finishes.
      running.queued = true;
      this.toast("Save queued — will run when the current save finishes");
      return;
    }
    const flow: SaveFlow & { kind: "saving" } = { kind: "saving", queued: false };
    this.saveFlow.to(flow, "save-requested");
    let outcome: SaveOutcome = "failed";
    try {
      outcome = await this.performSave();
    } finally {
      this.saveFlow.to({ kind: "idle" }, outcome);
      trace.mark("async", "async:promise", { what: "save", done: true });
      if (flow.queued && saveRerunAllowed(outcome)) {
        void this.saveNow(); // exactly one re-run, with the content of THAT moment
      }
    }
  }

  private async performSave(): Promise<SaveOutcome> {
    // Only the save that copies images sets this; a later plain save must not
    // repeat an earlier Save as's "N images could not be copied".
    this.lastSaveSkipped = 0;
    try {
      if (this.adapter instanceof TauriStorageAdapter) {
        // Desktop: the document IS a single .rnode file — save writes the
        // document row only. The first save has no file yet: it becomes a
        // "Save as…" that picks one, copies the referenced assets into it
        // and switches both the adapter and the asset store to it. Every
        // later save just rewrites the document row (T20).
        //
        // The progress bar exists for BOTH platforms. It used to be raised
        // only around the web zip, so on the desktop — the only place the app
        // is really used — Ctrl+S showed nothing at all until the final toast,
        // and a first save copying hundreds of images looked like a freeze.
        this.beginLongOp("Saving document…", false);
        try {
          if (!this.adapter.hasRoot) {
          const ok = await this.saveAsDesktop();
          if (ok === "refused") return "refused"; // the toast already says why
          if (!ok) {
            this.state.sync = "dirty";
            this.toast("Save cancelled — no file chosen");
            return "cancelled";
          }
        } else {
            // The GUI rename already renamed the file. This second call is the
            // net under it: if that rename failed (collision, locked file), the
            // save is the next chance to bring the two names back together.
            await this.syncFileNameToTitle();
            const target = this.adapter.currentPath;
            if (target) {
              // Last line of defence against the two-documents overwrite: the
              // adapter's current file must be THIS document's file. If it now
              // holds a different document, writing would destroy that map —
              // refuse and stay dirty so the user sees the mismatch. Only the
              // id is read (not the whole document), and a file that cannot be
              // read is refused too: the guard cannot vouch for what it would
              // overwrite.
              let existingId: string | null;
              try {
                existingId = await this.adapter.readDocumentIdAt(target);
              } catch (e) {
                this.state.sync = "dirty";
                this.toast(`Not saved — "${titleFromDocPath(target)}" cannot be read (${e instanceof Error ? e.message : String(e)})`);
                return "refused";
              }
              if (existingId && existingId !== this.model.doc.documentId) {
                this.state.sync = "dirty";
                this.toast(
                  `Not saved — "${titleFromDocPath(target)}" now contains a different document; refusing to overwrite it`
                );
                return "refused";
              }
            }
            this.setOpProgress("Writing document…", 0.9);
            await this.writeActiveDocDesktop();
          }
        } finally {
          this.endLongOp();
        }
        this.refreshSync();
        trace.mark("state", "state:sync", { status: this.state.sync, via: this.adapter.label });
        this.toast(
          this.lastSaveSkipped > 0
            ? `Saved — ${this.lastSaveSkipped} image${this.lastSaveSkipped === 1 ? "" : "s"} could not be copied (missing from the source file)`
            : this.savedNote()
        );
        return "saved";
      }
      // Change counts as they are NOW, before anything is serialized: the
      // adapter takes the documents synchronously, the portable file later.
      // Anything changed after this point stays unsaved, which can only
      // over-report — never call an unwritten edit saved.
      const revs = this.state.docs.map((d) => [d.documentId, this.revOf(d.documentId)] as const);
      // The FILE first. The web saves the same `.rnode` file the desktop does
      // — one SQLite database with the document and its images — so a map
      // moves between the two without an export. Browser storage used to go
      // first, and once the documents outgrew its ~5 MB quota its throw
      // aborted the save before the file was written at all.
      let fileWritten = false;
      let fileError: unknown = null;
      this.savedAsDownload = false;
      try {
        fileWritten = await this.writePortableRnode();
      } catch (e) {
        fileError = e;
      }
      // Then browser storage (what reopens the maps on the next visit). A
      // failure here is a warning, not a failed save, when the file is on disk.
      let localError: unknown = null;
      try {
        await this.adapter.save(this.storedDocs());
      } catch (e) {
        localError = e;
      }
      // A cancelled or failed file write is still a cancelled/failed save (the
      // catch below says which), even though browser storage was refreshed.
      if (fileError) throw fileError;
      if (localError && !fileWritten) throw localError;
      for (const [id, rev] of revs) this.markSaved(id, rev);
      if (!localError) this.workspaceDirty = false;
      this.refreshSync();
      this.upsertEntry(this.activeEntry());
      trace.mark("state", "state:sync", { status: this.state.sync, via: this.adapter.label });
      this.toast(
        this.savedAsDownload
          ? "brave" in navigator
            ? "Saved as a new download: Brave blocks overwriting files. To allow it, open brave://flags and enable File System Access"
            : "Saved as a new download: this browser cannot overwrite your file. Chrome and Edge can"
          : localError
          ? "Saved to the file — the browser's storage is full, so this map will not reopen by itself"
          : !fileWritten
            ? "Saved locally (no file chosen)"
            : this.lastSaveSkipped > 0
              ? `Saved — ${this.lastSaveSkipped} image${this.lastSaveSkipped === 1 ? "" : "s"} could not be written (missing from storage)`
              : this.savedNote()
      );
      return fileWritten ? "saved" : "cancelled";
    } catch (e) {
      this.state.sync = "dirty";
      if (e instanceof Error && e.name === "AbortError") {
        trace.mark("async", "async:cancel", { what: "save", reason: "abort" });
        this.toast("Save cancelled");
        return "cancelled";
      }
      // The reason, not "check storage": a missing file, a full disk and a
      // locked file need three different actions from the user.
      const why = e instanceof Error ? e.message : String(e);
      trace.error("save", why);
      this.toast(`Save failed — ${why}`);
      return "failed";
    }
  }

  /**
   * Write the active document into the adapter's file and record what was
   * written. The change count is read right before the call, and the adapter
   * serializes the document synchronously, before its first await — so the
   * count matches the bytes on their way to disk. An edit made while the
   * write is in flight bumps the count past it and stays unsaved.
   */
  private async writeActiveDocDesktop(create = false): Promise<void> {
    const doc = this.model.doc;
    const rev = this.revOf(doc.documentId);
    if (this.adapter instanceof TauriStorageAdapter) await this.adapter.save([doc], { create });
    else await this.adapter.save([doc]);
    this.markSaved(doc.documentId, rev);
  }

  /**
   * What browser storage holds: the open documents, plus the stored ones that
   * failed the open check at startup. Those are written back untouched — a
   * save that dropped them would turn a refused document into a deleted one.
   */
  private storedDocs(): RnodeDocument[] {
    return this.unopenable.length > 0 ? [...this.state.docs, ...this.unopenable] : this.state.docs;
  }

  /** The success toast; says so when the map changed while it was saving. */
  private savedNote(): string {
    return this.state.sync === "dirty" ? "Saved — changes made during the save are not saved yet" : "Saved";
  }

  /**
   * Desktop "Save as…": native file picker → copy every referenced asset
   * into the chosen `.rnode` file (all three levels + meta — the same
   * per-asset data the zip exporter iterates, inside SQLite instead of an
   * archive), then write the document and switch the storage adapter AND the
   * asset store to the file. The Renderer holds the same asset store
   * instance, so it starts reading the new file without any re-instantiation
   * (the T19 trap, unchanged).
   */
  async saveAsDesktop(): Promise<boolean | "refused"> {
    // The save dialog already knows the name: pre-fill it with the document
    // title typed in the GUI, so the real file takes that name.
    const file = await this.pickDesktopFile("save", docFileBaseName(this.model.doc.title));
    if (!file) return false;
    const assetStore = getAssetStore();
    if (!(assetStore instanceof TauriAssetStore) || !(this.adapter instanceof TauriStorageAdapter)) {
      return false;
    }
    // Overwrite protection: "Save as…" onto a file that already holds a
    // DIFFERENT document would destroy that map. The same document (a
    // re-save) or an empty file is fine.
    const read = await readForOverwrite(this.adapter, file);
    if (!read.ok) {
      this.toast(`"${titleFromDocPath(file)}" cannot be read (${read.reason}) — not overwriting it`);
      return "refused";
    }
    const existing = read.doc;
    if (existing && existing.documentId !== this.model.doc.documentId) {
      this.toast(`"${titleFromDocPath(file)}" contains a different document — saving here would overwrite it`);
      return "refused";
    }
    const doc = this.model.doc;
    const previousPath = this.adapter.currentPath;
    const previousFile = this.docFilePaths.get(doc.documentId);
    const previousTitle = doc.title;
    // adoptFile reads from the current path FIRST, then switches: the assets
    // are never re-written into the same store before the file exists. Its
    // return value counts the referenced assets that could not be copied
    // (missing from the source) — the final "Saved" toast reports them.
    this.lastSaveSkipped = await assetStore.adoptFile(
      file,
      [...referencedAssetIds(this.sheet)],
      // Copying the images IS the first save on a picture-heavy map: without
      // this the bar would sit at zero for the whole of it.
      (phase, done, total) => {
        const base = phase === "read" ? 0.05 : 0.35;
        const span = phase === "read" ? 0.3 : 0.55;
        this.setOpProgress(
          phase === "read" ? `Reading images… ${done}/${total}` : `Copying images… ${done}/${total}`,
          base + (total > 0 ? (done / total) * span : span)
        );
      }
    );
    // Only now: a failed copy must not leave the map tied to the file.
    this.docFilePaths.set(doc.documentId, file);
    this.adapter.setRoot(file);
    // The chosen file's name becomes the document's name, so the title in the
    // GUI matches what the user just typed into the save dialog.
    this.adoptFileTitle(file);
    // The ACTIVE document is saved, not docs[0]: on desktop the sidebar may
    // still carry the never-saved sample, and saving it over the chosen file
    // would corrupt the document on disk. Save as is the one write allowed to
    // create the file.
    try {
      await this.writeActiveDocDesktop(true);
    } catch (e) {
      // The map was not written, so it has no new file. Left pointing at it,
      // the next Ctrl+S would be a plain save, which refuses to create the
      // file: no save could succeed, and the picker would never come back.
      if (previousFile) this.docFilePaths.set(doc.documentId, previousFile);
      else this.docFilePaths.delete(doc.documentId);
      // Another map may have been opened meanwhile: its file stays.
      if (this.adapter.currentPath === file) {
        this.adapter.setRoot(previousPath);
        assetStore.setRoot(previousPath);
      }
      doc.title = previousTitle;
      if (this.model.doc === doc) this.upsertEntry(this.activeEntry());
      throw e;
    }
    return true;
  }

  /**
   * Make the document wear its file's name.
   *
   * The title in the GUI and the name on disk are one value seen from two
   * places, and the file is the side the user can see in Explorer — so on open
   * the file wins. Nothing is written: this removes the case that started all
   * of it, opening `progetto.rnode` and being shown "Untitled map".
   */
  private adoptFileTitle(path: string): void {
    const title = titleFromDocPath(path);
    this.model.doc.title = title;
    this.upsertEntry(this.activeEntry());
  }

  /**
   * Rename the real file to match the title the user just confirmed.
   *
   * It runs on the rename itself, not at the next save: two names are not
   * "linked" if they agree only after a Ctrl+S the user might never press.
   *
   * This replaces a rename that copied every asset into a fresh file through
   * the IPC and then deleted the old one — work proportional to the images, so
   * renaming a map full of pictures cost as much as saving it from scratch.
   * `rename_document` moves a directory entry instead: same cost at 1MB and at
   * 1GB. The asset store is switched with the adapter, never after: they read
   * the same file and a gap between them is the T19 trap.
   *
   * On a name collision the file keeps its name and the toast says so. The
   * typed title is deliberately left alone — silently reverting what someone
   * just wrote is worse than a mismatch they have been told about.
   */
  private renameChain: Promise<void> = Promise.resolve();

  /**
   * Renames run one at a time, in order.
   *
   * Rename in the GUI and press Ctrl+S straight away and two renames overlap:
   * the second still reads the OLD path, tries a move whose source has already
   * gone, and reports failure for an operation that in fact succeeded. Queueing
   * makes the save observe the path the rename just installed.
   */
  private syncFileNameToTitle(doc?: RnodeDocument): Promise<void> {
    this.renameChain = this.renameChain.then(() => this.renameFileToTitleOnce(doc));
    return this.renameChain;
  }

  /**
   * Rename `doc`'s own file to match its title. Runs on the rename itself,
   * not at the next save — and for EVERY document, not just the active one:
   * renaming a map in the sidebar must rename its file even when another map
   * is on screen.
   *
   * The adapter/asset-store roots follow only when they already point at the
   * file being renamed (i.e. it belongs to the active document). Renaming
   * another open document must not drag the active document's file with it.
   */
  private async renameFileToTitleOnce(doc: RnodeDocument = this.model.doc): Promise<void> {
    if (!(this.adapter instanceof TauriStorageAdapter)) return this.renamePortableFilesToTitle(doc);
    const current = this.docFilePaths.get(doc.documentId);
    if (!current) return; // never saved: the first "Save as…" chooses the name
    if (typeof window === "undefined" || !window.__TAURI__) return;
    const base = docFileBaseName(doc.title);
    const target = pathDirname(current) + base + ".rnode";
    // Exact: "notes" → "Notes" is a rename too. Skipped, the file kept the old
    // name and gave it back to the map on the next open.
    if (target === current) return;
    try {
      await window.__TAURI__.core.invoke("rename_document", { from: current, to: target });
      trace.mark("files", "files:rename", { from: current, to: target });
    } catch (e) {
      trace.error("rename", String(e));
      trace.mark("files", "files:failure", { op: "rename", error: String(e) });
      this.toast(`Could not rename the file to "${base}.rnode" — it is still "${titleFromDocPath(current)}.rnode"`);
      return;
    }
    if (this.adapter.currentPath === current) {
      this.adapter.setRoot(target);
      const assetStore = getAssetStore();
      if (assetStore instanceof TauriAssetStore) assetStore.setRoot(target);
    }
    this.docFilePaths.set(doc.documentId, target);
    this.toast(`Renamed to "${base}.rnode"`);
    this.notify();
  }

  /**
   * Web: a file saved through the picker keeps the name it was first saved
   * with, because every later save overwrites it through the stored handle.
   * Rename it in place where the browser supports `FileSystemFileHandle.move`;
   * otherwise forget the handle, so the next save asks where to save with the
   * new name already filled in.
   */
  private async renamePortableFilesToTitle(doc: RnodeDocument): Promise<void> {
    const base = docFileBaseName(doc.title);
    const extensions: Record<PortableFormat, string> = { rnode: ".rnode", json: ".rnode.json", zip: ".rnode.zip" };
    for (const format of Object.keys(extensions) as PortableFormat[]) {
      const key = portableFileKey(doc.documentId, format);
      const handle = this.fileHandles.get(key) ?? (await this.loadFileHandle(key));
      if (!handle) continue;
      const target = base + extensions[format];
      if (handle.name === target) continue;
      const move = (handle as FileSystemFileHandle & { move?: (name: string) => Promise<void> }).move;
      try {
        if (typeof move !== "function") throw new Error("FileSystemFileHandle.move is not supported");
        await move.call(handle, target);
        this.fileHandles.set(key, handle);
        await this.storeFileHandle(key, handle);
        trace.mark("files", "files:rename", { from: handle.name, to: target, via: "handle" });
        this.toast(`Renamed to "${target}"`);
      } catch (e) {
        trace.mark("files", "files:failure", { op: "rename", error: String(e) });
        this.fileHandles.delete(key);
        await this.clearFileHandle(key);
        this.toast(`The browser cannot rename "${handle.name}" — the next save asks where to save "${target}"`);
      }
    }
  }

  /**
   * Desktop "Open…": native file picker → read the document from the file →
   * switch both the adapter and the asset store to it. The path is switched
   * only after the document is known to be valid, so a wrong file never moves
   * the app away from the current document.
   */
  async openDesktop(): Promise<boolean> {
    const file = await this.pickDesktopFile("open");
    if (!file) return false;
    trace.mark("files", "files:open", { path: file });
    const assetStore = getAssetStore();
    if (!(assetStore instanceof TauriAssetStore) || !(this.adapter instanceof TauriStorageAdapter)) {
      return false;
    }
    let doc: RnodeDocument | null;
    try {
      doc = await this.adapter.readDocumentAt(file);
    } catch (e) {
      const err = e instanceof DocumentLoadError ? e : new DocumentLoadError("sqlite", e instanceof Error ? e.message : String(e));
      trace.error(`open:${err.kind}`, err.message);
      this.toast(`Cannot open "${file.split(/[\\/]/).pop() ?? file}" — ${documentLoadErrorLabel(err.kind)}`);
      return false;
    }
    if (!doc) {
      this.toast("Not a valid R-node document in that file");
      return false;
    }
    // The file becomes THIS document's file before switchToDoc runs (inside
    // importDocument): the switch points the adapter and the asset
    // store at it — both roots always move together (the T19 trap).
    const previousPath = this.docFilePaths.get(doc.documentId);
    this.docFilePaths.set(doc.documentId, file);
    if (!this.importDocument(doc)) {
      // Declined or refused: the open copy (if any) keeps its own file.
      if (previousPath) this.docFilePaths.set(doc.documentId, previousPath);
      else this.docFilePaths.delete(doc.documentId);
      if (!this.importDeclined) this.toast(`Cannot open "${titleFromDocPath(file)}" — ${documentLoadErrorLabel("incompatible-schema")}`);
      return false;
    }
    // The file's name IS the document's name from here on. Nothing is renamed
    // on disk — the title simply stops disagreeing with the file it came from.
    this.adoptFileTitle(file);
    // The adapter now reads and writes this very file: nothing to save yet.
    this.markSaved(doc.documentId, this.revOf(doc.documentId));
    this.refreshSync();
    trace.mark("state", "state:sync", { status: "saved", via: "open" });
    this.notify();
    this.toast(`Opened "${titleFromDocPath(file)}"`);
    return true;
  }

  /**
   * Re-entrancy guard: the native dialog is modal, so a second click while
   * one is open must not queue another dialog — stacked pickers were part of
   * the "Open keeps reopening" report. The flag is reset when the dialog
   * closes (picked or cancelled), never by a timeout.
   */
  private pickBusy = false;

  private async pickDesktopFile(mode: "open" | "save", suggestedName?: string): Promise<string | null> {
    if (typeof window === "undefined" || !window.__TAURI__) return null;
    if (this.pickBusy) return null;
    this.pickBusy = true;
    try {
      return (
        ((await window.__TAURI__.core.invoke("pick_document_file", {
          mode,
          suggestedName: mode === "save" ? suggestedName : undefined,
        })) as string | null) ?? null
      );
    } catch {
      return null;
    } finally {
      this.pickBusy = false;
    }
  }

  /**
   * Write a portable file (`.rnode.json` or `.rnode.zip`): stored file handle
   * → silent overwrite; File System Access picker → user chooses once, then
   * every later save overwrites the same file; download as fallback. Returns
   * true when a file was written or downloaded, false when the user cancelled
   * the picker (the document is still persisted to app storage).
   */
  /**
   * Where a portable save goes: the stored handle for this document+format,
   * else a handle the user picks now, else "download". Null = the user
   * cancelled the picker.
   *
   * Asked BEFORE the file is built: `showSaveFilePicker` needs a live user
   * activation, and building a picture-heavy `.rnode` outlasts it — the picker
   * then threw, and the save fell back to a download without a word.
   */
  private async portableTarget(
    fileName: string,
    pickerType: { description: string; accept: Record<string, string[]> },
    format: PortableFormat
  ): Promise<FileSystemFileHandle | "download" | null> {
    const key = portableFileKey(this.model.doc.documentId, format);
    // 1) The stored handle for THIS format → silent overwrite, no dialog.
    let handle = this.fileHandles.get(key) ?? null;
    if (!handle) {
      handle = await this.loadFileHandle(key);
      if (handle) this.fileHandles.set(key, handle);
    }
    if (handle) {
      const leave = await this.mayWrite(handle);
      if (leave === "yes") return handle;
      // Just asked and not granted. Going on to the picker would fail (the key
      // press has expired by now) and end in a download: a second file beside
      // the user's own.
      if (leave === "refused") {
        throw new Error(`${handle.name ? `"${handle.name}"` : "your file"} was not updated: the browser needs your permission to write to it. Press Ctrl+S again and allow it`);
      }
    }
    // 2) No handle but the API exists → let the user pick where to save.
    if (typeof window !== "undefined" && typeof window.showSaveFilePicker === "function") {
      try {
        const picked = await window.showSaveFilePicker({ suggestedName: fileName, types: [pickerType] });
        this.fileHandles.set(key, picked);
        await this.storeFileHandle(key, picked);
        return picked;
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") return null;
        const name = (e as { name?: string } | null)?.name;
        const active = typeof navigator !== "undefined" ? navigator.userActivation?.isActive : undefined;
        if (name === "SecurityError" && (active === false || /gesture|activation/i.test(String(e)))) {
          throw new Error("the browser did not open the file window. Press Ctrl+S again to choose the file");
        }
        // The picker does not work here at all (an embedded page) → download.
        trace.error("save:picker", String(e));
      }
    }
    return "download";
  }

  /**
   * After a reload the browser wants the user's leave again to write to the
   * file. Asked here, while the Ctrl+S press still counts: by the time a
   * picture-heavy file is built it does not, and the write was refused.
   */
  private async mayWrite(handle: FileSystemFileHandle): Promise<"yes" | "blocked" | "refused"> {
    const h = handle as FileSystemFileHandle & Partial<Record<"queryPermission" | "requestPermission", (d: { mode: "readwrite" }) => Promise<PermissionState>>>;
    if (!h.queryPermission || !h.requestPermission) return "yes";
    try {
      const now = await h.queryPermission({ mode: "readwrite" });
      if (now === "granted") return "yes";
      // Blocked for good: nothing will be asked, so the picker can still open.
      if (now === "denied") return "blocked";
      return (await h.requestPermission({ mode: "readwrite" })) === "granted" ? "yes" : "refused";
    } catch {
      return "refused"; // it could not even ask (no key press behind this save)
    }
  }

  /** The last save could only download a copy (see portableTarget). */
  private savedAsDownload = false;

  private async writePortableBytes(
    content: Blob | SqliteFile,
    fileName: string,
    pickerType: { description: string; accept: Record<string, string[]> },
    format: PortableFormat,
    target?: FileSystemFileHandle | "download" | null,
    hooks: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {}
  ): Promise<boolean> {
    const key = portableFileKey(this.model.doc.documentId, format);
    const where = target === undefined ? await this.portableTarget(fileName, pickerType, format) : target;
    if (where === null) return false;
    if (where !== "download") {
      let writable: FileSystemWritableFileStream | null = null;
      let unreadable = false;
      try {
        writable = await where.createWritable();
        // The user's file is replaced only by close(): until then a cancel or
        // a failure leaves it as it was.
        if (content instanceof Blob) await writable.write(content);
        else {
          const chunks = content.chunks();
          let writing: Promise<void> = Promise.resolve();
          let failed: unknown = null;
          for (let at = 0; ; ) {
            // The next chunk is read while this one is being written.
            const next = await chunks.next().catch((e: unknown) => { unreadable = true; throw e; });
            await writing;
            if (failed) throw failed;
            if (hooks.signal?.aborted) throw new DOMException("Operation aborted", "AbortError");
            hooks.onProgress?.(at / content.size);
            if (next.done) break;
            at += next.value.byteLength;
            writing = writable.write(next.value).catch((e: unknown) => { failed = e; });
          }
        }
        await writable.close();
        trace.mark("files", "files:write", { format, bytes: content.size, via: "handle" });
        return true;
      } catch (e) {
        trace.error("save:file", String(e));
        await writable?.abort?.().catch(() => { /* already closed or failed */ });
        if (hooks.signal?.aborted || unreadable) throw e;
        const kind = (e as { name?: string } | null)?.name;
        // Handle stale (file moved/deleted, permission revoked) → forget it,
        // and the next save asks where. Any other failure (a full disk) keeps
        // it: the file is still the one. Never a downloaded copy instead: it
        // looked like the save, while the user's own file stayed old.
        const stale = kind === "NotFoundError" || kind === "NotAllowedError" || kind === "NoModificationAllowedError";
        if (stale) {
          this.fileHandles.delete(key);
          await this.clearFileHandle(key);
        }
        const why = e instanceof Error ? e.message || e.name : String(e);
        throw new Error(`your file was not updated (${why})${stale ? ". Press Ctrl+S again to choose the file" : ""}`);
      }
    }

    // No file can be written from here: download the CURRENT content.
    this.savedAsDownload = true;
    const blob = content instanceof Blob ? content : await content.toBlob();
    if (hooks.signal?.aborted) throw new DOMException("Operation aborted", "AbortError");
    this.download(blob, fileName);
    trace.mark("err", "err:fallback", { what: "portable-save", format, bytes: blob.size });
    trace.mark("files", "files:write", { format, bytes: blob.size, via: "download" });
    return true;
  }

  /**
   * Referenced assets whose original bytes are gone (a compact .rnode.zip
   * import). A complete export of them would silently ship the resized
   * level, so the count is shown before generating (T18-B).
   */
  private degradedAssetCount(): number {
    const referenced = referencedAssetIds(this.sheet);
    return this.sheet.attachments.filter((a) => a.originalLost && referenced.has(a.id)).length;
  }

  /**
   * Portable save as a `.rnode` — the desktop's own file format. Building it
   * copies every referenced image into the SQLite file, so on a picture-heavy
   * map it is the long part of the save: it reports into the progress bar and
   * can be cancelled between images.
   */
  private async writePortableRnode(): Promise<boolean> {
    const pickerType = { description: "R-node document", accept: { "application/vnd.sqlite3": [".rnode"] } };
    // Where to write is settled while the Ctrl+S activation is still alive.
    const target = await this.portableTarget(this.docRnodeName(), pickerType, "rnode");
    if (target === null) return false;
    const signal = this.beginLongOp("Saving document…", true);
    let lastProgressAt = 0;
    try {
      const { file, skipped } = await buildRnodeFile(this.model.doc, this.sheet, getAssetStore(), {
        signal,
        onProgress: (f) => {
          const now = typeof performance !== "undefined" ? performance.now() : 0;
          if (f >= 1 || now - lastProgressAt >= 100) {
            lastProgressAt = now;
            this.setOpProgress("Collecting images…", f * 0.1);
          }
        },
      });
      this.lastSaveSkipped = skipped;
      this.setOpProgress("Writing document…", 0.1);
      // Awaited here: the progress bar stays up until the file is written.
      return await this.writePortableBytes(file, this.docRnodeName(), pickerType, "rnode", target, {
        signal,
        onProgress: (f) => this.setOpProgress("Writing document…", 0.1 + f * 0.9),
      });
    } finally {
      this.endLongOp();
    }
  }

  /**
   * Manual export in either mode (complete = originals, compact = display
   * levels only). Downloads the file directly: the save flow owns the file
   * handle, an explicit export asks the OS for a location every time.
   */
  async exportRnodeZip(mode: RnodeZipMode): Promise<void> {
    const store = getAssetStore();
    const estimate = await estimateRnodeZip(this.model.doc, this.sheet, store, mode);
    const est = formatBytes(estimate);
    // Compact is explicitly lossy, so only complete mode must warn about
    // assets whose originals are gone (T18-B).
    const degraded = mode === "complete" ? this.degradedAssetCount() : 0;
    this.toast(
      degraded > 0
        ? `${degraded} asset${degraded === 1 ? "" : "s"} lost their original in a compact import — exporting display levels (~${est})`
        : `Exporting .rnode.zip (~${est})…`
    );
    const bytes = await buildRnodeZip(this.model.doc, this.sheet, store, mode);
    trace.mark("data", "data:serialize", { format: "zip", mode, bytes: bytes.length });
    trace.mark("data", "data:export", { format: "zip", mode });
    this.download(new Blob([bytes.slice().buffer], { type: "application/zip" }), this.docZipName());
  }

  private async storeFileHandle(key: string, handle: FileSystemFileHandle): Promise<void> {
    if (typeof indexedDB === "undefined") return;
    try {
      const db = await this.openIdb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("file-handles", "readwrite");
        tx.objectStore("file-handles").put(handle, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      /* handle persistence is best-effort */
    }
  }

  private async loadFileHandle(key: string): Promise<FileSystemFileHandle | null> {
    if (typeof indexedDB === "undefined") return null;
    try {
      const db = await this.openIdb();
      return await new Promise<FileSystemFileHandle | null>((resolve, reject) => {
        const tx = db.transaction("file-handles", "readonly");
        const req = tx.objectStore("file-handles").get(key);
        req.onsuccess = () => resolve((req.result as FileSystemFileHandle | undefined) ?? null);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return null;
    }
  }

  private async clearFileHandle(key: string): Promise<void> {
    if (typeof indexedDB === "undefined") return;
    try {
      const db = await this.openIdb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("file-handles", "readwrite");
        tx.objectStore("file-handles").delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      /* best-effort */
    }
  }

  /** One connection for the session (each call used to open a new one and
   *  never close it); a failed open is retried by the next call. */
  private idbPromise: Promise<IDBDatabase> | null = null;

  private openIdb(): Promise<IDBDatabase> {
    this.idbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("r-node", 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("file-handles")) db.createObjectStore("file-handles");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch((e) => {
      this.idbPromise = null;
      throw e;
    });
    return this.idbPromise;
  }

  /**
   * Open a file (file picker): .rnode (the desktop's SQLite document),
   * .rnode.zip (map + images), .rnode.json and legacy .rmind.json (plain
   * documents). The container is sniffed by its magic bytes ("SQLite format
   * 3", PK\x03\x04), never by extension alone.
   */
  async loadFile(): Promise<void> {
    // Desktop: "Open" picks the .rnode file itself. The web file-input flow
    // below stays for the browser.
    if (this.adapter instanceof TauriStorageAdapter) {
      await this.openDesktop();
      return;
    }
    const picked = await this.pickWebFile();
    if (!picked) return;
    const { file, handle } = picked;
    trace.mark("files", "files:open", { name: file.name, bytes: file.size });
    try {
      const head16 = new Uint8Array(await file.slice(0, 16).arrayBuffer());
      if (isSqliteFile(head16)) {
        await this.openRnodeBytes(new Uint8Array(await file.arrayBuffer()), file.name, handle);
        return;
      }
      const buf = await file.arrayBuffer();
      const head = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
      const isZip = head.length === 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
      if (isZip) {
        const doc = await importRnodeZip(new Uint8Array(buf), getAssetStore());
        if (!doc) {
          this.toast("Not a valid R-node file");
          return;
        }
        const id = this.importDocument(doc);
        if (id) await this.settleOpenedDocument();
        if (id) this.toast(`Opened ${file.name}`);
        else if (!this.importDeclined) this.toast("Not a valid R-node file");
        return;
      }
      const text = new TextDecoder().decode(buf);
      const id = this.importDocumentFromJson(text);
      if (id) await this.settleOpenedDocument();
      if (id) this.toast(`Opened ${file.name}`);
      else if (!this.importDeclined) this.toast("Not a valid R-node file");
    } catch (e) {
      trace.error("loadFile", e instanceof Error ? e.message : String(e));
      this.toast("Could not read the file");
    }
  }

  /**
   * Ask for a file to open. The File System Access picker is preferred
   * because it hands back a HANDLE: an opened `.rnode` is then saved back
   * into the same file by Ctrl+S, the way the desktop works. Elsewhere
   * (Firefox, Safari) a plain file input — the file opens, and the first
   * save asks where to put it.
   */
  private async pickWebFile(): Promise<{ file: File; handle: FileSystemFileHandle | null } | null> {
    if (typeof window.showOpenFilePicker === "function") {
      try {
        const [handle] = await window.showOpenFilePicker({
          types: [
            {
              description: "R-node document",
              accept: {
                "application/vnd.sqlite3": [".rnode"],
                "application/zip": [".zip"],
                "application/json": [".json"],
              },
            },
          ],
        });
        if (!handle) return null;
        return { file: await handle.getFile(), handle };
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") return null;
        // picker refused (permissions, embedded frame) → plain input below
      }
    }
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".rnode,.rnode.json,.rmind.json,.rnode.zip,application/json,application/zip";
    const file: File | null = await new Promise((resolve) => {
      input.onchange = (): void => resolve(input.files?.[0] ?? null);
      // Without this a dismissed dialog left the promise pending forever.
      input.addEventListener("cancel", () => resolve(null), { once: true });
      input.click();
    });
    return file ? { file, handle: null } : null;
  }

  /**
   * Open a desktop `.rnode` in the browser: images into the asset store, the
   * document through the same validation as every other open, and — as on
   * the desktop — the file's name becomes the map's title. With a handle the
   * file is remembered, so the next save overwrites it.
   */
  private async openRnodeBytes(bytes: Uint8Array, fileName: string, handle: FileSystemFileHandle | null): Promise<void> {
    this.beginLongOp("Opening document…", false, "open");
    let result: Awaited<ReturnType<typeof readRnodeFile>>;
    try {
      result = await readRnodeFile(bytes, getAssetStore(), {
        onProgress: (f) => this.setOpProgress("Reading images…", f, "open"),
      });
    } finally {
      this.endLongOp("open");
    }
    if (!result.ok) {
      trace.mark("files", "files:failure", { op: "open-rnode", error: result.error });
      this.toast(
        result.error === "not-rnode"
          ? "Not a valid R-node file"
          : `Could not open ${fileName}: ${documentLoadErrorLabel(result.error)}`
      );
      return;
    }
    const id = this.importDocument(result.doc);
    if (!id) {
      if (!this.importDeclined) this.toast(`Could not open ${fileName}: ${documentLoadErrorLabel("incompatible-schema")}`);
      return;
    }
    this.adoptFileTitle(fileName);
    if (handle) {
      const key = portableFileKey(id, "rnode");
      this.fileHandles.set(key, handle);
      await this.storeFileHandle(key, handle);
    }
    await this.settleOpenedDocument();
    this.notify();
    this.toast(
      result.skipped > 0
        ? `Opened ${fileName} — ${result.skipped} image${result.skipped === 1 ? "" : "s"} missing from the file`
        : `Opened ${fileName}`
    );
  }

  /**
   * A document just opened from a file on the web is identical to that file,
   * but only lives in memory: `importDocumentFromJson` marks it dirty for
   * that reason. Copy it into app storage, so the indicator says "saved"
   * instead of asking for a save that would change nothing. An edit made
   * while the copy runs, or a storage failure, leaves it dirty.
   */
  private async settleOpenedDocument(): Promise<void> {
    const id = this.model.doc.documentId;
    const rev = this.revOf(id);
    try {
      await this.adapter.save(this.storedDocs());
    } catch {
      return;
    }
    this.markSaved(id, rev);
    this.refreshSync();
    if (this.state.sync === "dirty") return;
    trace.mark("state", "state:sync", { status: "saved", via: "open" });
    this.notify();
  }

  /**
   * Parse, validate and open a .rnode.json document. Returns the imported
   * document id, or null if the text is not a valid R-node document.
   */
  importDocumentFromJson(text: string): string | null {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
      trace.mark("data", "data:deserialize", { chars: text.length });
    } catch {
      return null;
    }
    return this.importDocument(raw);
  }

  /**
   * Validate and open a parsed document. It takes ownership: parts of `raw`
   * become the open map, so the caller must not go on using it.
   */
  private importDocument(raw: unknown): string | null {
    this.importDeclined = false;
    const doc = this.validateImportedDoc(raw);
    if (!doc) return null;
    // Opening a file whose document is already known REPLACES the known copy
    // (identity is the documentId — a copy made in Explorer has the same one):
    // the open map, or one parked in the library. With unsaved changes on that
    // copy, ask first — replacing it silently threw them away.
    const isActive = doc.documentId === this.model.doc.documentId;
    const known = this.state.library.find((e) => e.documentId === doc.documentId);
    const unsaved = isActive ? this.isDocDirty(doc.documentId) : this.isDocDirty(doc.documentId) || !!known?.unsaved;
    if (unsaved) {
      const title = isActive ? this.model.doc.title : known?.title ?? doc.title;
      const ok =
        typeof window === "undefined" || typeof window.confirm !== "function" ||
        window.confirm(`"${title}" has unsaved changes. Replace it with the file's version and lose them?`);
      if (!ok) {
        this.importDeclined = true;
        this.toast("Open cancelled — the open copy keeps its unsaved changes");
        return null;
      }
    }
    trace.mark("data", "data:import", { docId: doc.documentId, nodes: Object.keys(doc.sheets[0].nodes).length });
    // One document at a time: the map being left goes to the library.
    if (!isActive) this.parkActive();
    this.activate(doc);
    this.markDirty(doc.documentId); // loaded from disk — not yet in app storage
    this.normalizeBranchColors(this.sheet);
    this.dropGroupPlaceholders(this.sheet);
    this.notify();
    return doc.documentId;
  }

  /** Structural validation + sanitization of an imported document. */
  private validateImportedDoc(raw: unknown): RnodeDocument | null {
    if (!raw || typeof raw !== "object") return null;
    const d = raw as Partial<RnodeDocument>;
    if (typeof d.documentId !== "string" || d.documentId.length === 0) return null;
    if (!Array.isArray(d.sheets) || d.sheets.length === 0) return null;
    const s = d.sheets[0] as Partial<Sheet> | undefined;
    if (!s || typeof s.rootNodeId !== "string" || !s.nodes || typeof s.nodes !== "object") return null;
    const rawNodes = s.nodes as Record<string, unknown>;
    const root = rawNodes[s.rootNodeId];
    if (!root || typeof root !== "object") return null;

    const nodes: Record<string, MindNode> = {};
    for (const [id, n] of Object.entries(rawNodes)) {
      if (!n || typeof n !== "object") continue;
      const node = n as Partial<MindNode>;
      const position = (typeof node.position === "object" && node.position ? node.position : {}) as Partial<Position>;
      nodes[id] = {
        id,
        type: typeof node.type === "string" ? node.type : "subtopic",
        parentId: typeof node.parentId === "string" || node.parentId === null ? node.parentId : null,
        childrenIds: Array.isArray(node.childrenIds) ? node.childrenIds.filter((c): c is string => typeof c === "string") : [],
        title: typeof node.title === "string" ? node.title : "",
        titleRuns: sanitizeTitleRuns(node.titleRuns),
        // Every Position field: this is the startup door too, and dropping
        // offsets or branchFree here would rewrite every map on each launch.
        position: {
          x: typeof position.x === "number" && Number.isFinite(position.x) ? position.x : 0,
          y: typeof position.y === "number" && Number.isFinite(position.y) ? position.y : 0,
          manual: !!position.manual,
          ...(position.branchFree === true ? { branchFree: true } : {}),
          ...(typeof position.offsetX === "number" ? { offsetX: position.offsetX } : {}),
          ...(typeof position.offsetY === "number" ? { offsetY: position.offsetY } : {}),
        },
        style: (typeof node.style === "object" && node.style ? node.style : {}) as Style,
        collapsed: !!node.collapsed,
        labels: Array.isArray(node.labels) ? node.labels.filter((l): l is string => typeof l === "string") : [],
        markers: Array.isArray(node.markers) ? node.markers.filter((m): m is string => typeof m === "string") : [],
        notes: typeof node.notes === "string" ? node.notes : "",
        task: typeof node.task === "object" && node.task ? (node.task as TaskInfo) : null,
        metadata: {
          createdAt: typeof node.metadata?.createdAt === "string" ? node.metadata.createdAt : nowIso(),
          updatedAt: typeof node.metadata?.updatedAt === "string" ? node.metadata.updatedAt : nowIso(),
        },
      };
    }

    const sheet: Sheet = {
      sheetId: typeof s.sheetId === "string" ? s.sheetId : uid("s"),
      title: typeof s.title === "string" ? s.title : "Map 1",
      structure: {
        structureType: s.structure?.structureType ?? "mindmap",
        orientation: s.structure?.orientation ?? "horizontal",
        padding: typeof s.structure?.padding === "number" ? s.structure.padding : 18,
        compactMode: !!s.structure?.compactMode,
        autoBalance: s.structure?.autoBalance ?? true,
        freePositioningBranches: !!s.structure?.freePositioningBranches,
        allowManualPositioning: s.structure?.allowManualPositioning ?? true,
        connectorStyle: s.structure?.connectorStyle ?? "curved",
      },
      rootNodeId: s.rootNodeId,
      nodes,
      relationships: Array.isArray(s.relationships) ? s.relationships : [],
      boundaries: Array.isArray(s.boundaries) ? s.boundaries : [],
      summaries: Array.isArray(s.summaries) ? s.summaries : [],
      callouts: Array.isArray(s.callouts) ? s.callouts : [],
      labels: Array.isArray(s.labels) ? s.labels : [],
      zones: Array.isArray(s.zones) ? s.zones : [],
      attachments: Array.isArray(s.attachments) ? s.attachments : [],
      comments: Array.isArray(s.comments) ? s.comments : [],
      presentation: typeof s.presentation === "object" && s.presentation ? s.presentation : {},
    };

    // Topology. Dangling references are dropped — they point at nothing, so
    // removing them loses nothing. Anything still incoherent after that (a
    // cycle, a child listed under the wrong parent) is refused: it used to
    // open, then hang the first tree walk or corrupt the next edit, and in
    // production nothing checked it.
    for (const n of Object.values(nodes)) n.childrenIds = n.childrenIds.filter((c) => !!nodes[c]);
    // An arrow may also end on a group: those ends are boundary ids.
    const groupIds = new Set(sheet.boundaries.map((g) => g?.id));
    const isEnd = (id: string): boolean => !!nodes[id] || groupIds.has(id);
    sheet.relationships = sheet.relationships.filter((r) => !!r && isEnd(r.fromId) && isEnd(r.toId));
    try {
      validateSheet(sheet);
    } catch (e) {
      trace.error("import:topology", e instanceof Error ? e.message : String(e));
      return null;
    }

    // Font defaults v2: main topics and subtopics still on the OLD defaults
    // (14/600 and 12/400, or no size at all) move to 16/500. A size or weight
    // someone chose by hand differs from those and is left alone. Runs once
    // per document: the marker below is saved with it.
    const fontDefaults = typeof d.settings?.fontDefaults === "number" ? d.settings.fontDefaults : 1;
    if (fontDefaults < FONT_DEFAULTS_VERSION) {
      for (const n of Object.values(nodes)) {
        const size = n.style.fontSize;
        const weight = n.style.fontWeight;
        const oldMain = n.type === "main" && (size === undefined || size === 14) && (weight === undefined || weight === 600);
        const oldSub = n.type === "subtopic" && (size === undefined || size === 12) && (weight === undefined || weight === 400);
        if (oldMain || oldSub) n.style = { ...n.style, fontSize: TOPIC_FONT_SIZE, fontWeight: TOPIC_FONT_WEIGHT };
      }
    }

    return {
      schemaVersion: typeof d.schemaVersion === "string" ? d.schemaVersion : SCHEMA_VERSION,
      documentId: d.documentId,
      title: typeof d.title === "string" ? d.title : "Imported map",
      createdAt: typeof d.createdAt === "string" ? d.createdAt : nowIso(),
      updatedAt: typeof d.updatedAt === "string" ? d.updatedAt : nowIso(),
      archived: !!d.archived,
      pinned: !!d.pinned,
      settings: {
        theme: asThemeName(d.settings?.theme),
        background: typeof d.settings?.background === "string" ? d.settings.background : undefined,
        grid: asGridPattern(d.settings?.grid),
        showOutliner: !!d.settings?.showOutliner,
        showInspector: d.settings?.showInspector ?? true,
        fontDefaults: FONT_DEFAULTS_VERSION,
      },
      themeId: typeof d.themeId === "string" ? d.themeId : `r-node-${asThemeName(d.settings?.theme)}`,
      sheets: [sheet],
    };
  }

  private docFileName(): string {
    return `${docFileBaseName(this.model.doc.title)}.rnode.json`;
  }

  private docZipName(): string {
    return `${docFileBaseName(this.model.doc.title)}.rnode.zip`;
  }

  private docRnodeName(): string {
    return `${docFileBaseName(this.model.doc.title)}.rnode`;
  }

  // -------------------------------------------------------------------------
  // Selection
  // -------------------------------------------------------------------------

  /** The one door to the selection fields (see SelectionTarget). */
  private setSelectionTarget(target: SelectionTarget): void {
    Object.assign(this.state, selectionFields(target));
  }

  select(id: string, opts?: { additive?: boolean; center?: boolean }): void {
    // The canvas pointer handler runs before the textarea blur fires. Commit
    // the in-progress edit here so clicking away never loses typed text.
    this.commitDraftOnLeave();
    const additive = opts?.additive ?? false;
    let sel: string[];
    if (additive) {
      sel = this.state.selection.includes(id) ? this.state.selection.filter((s) => s !== id) : [...this.state.selection, id];
    } else {
      sel = [id];
    }
    trace.mark("ui", "ui:selection", { count: sel.length, additive });
    this.setSelectionTarget({ kind: "nodes", ids: sel });
    this.state.editingId = null;
    this.state.pendingInsert = null;
    if (opts?.center) this.centerOnNode(id);
    this.notify();
  }

  selectMany(ids: string[], opts?: { additive?: boolean }): void {
    this.commitDraftOnLeave();
    let next = [...ids];
    if (opts?.additive) {
      const set = new Set(this.state.selection);
      for (const id of ids) {
        if (set.has(id)) set.delete(id);
        else set.add(id);
      }
      next = [...set];
    }
    trace.mark("ui", "ui:selection", { count: next.length, additive: !!opts?.additive });
    this.setSelectionTarget({ kind: "nodes", ids: next });
    this.state.editingId = null;
    this.notify();
  }

  clearSelection(): void {
    this.commitDraftOnLeave();
    if (
      this.state.selection.length === 0 &&
      !this.state.relSel &&
      !this.state.groupSel &&
      !this.state.summarySel &&
      !this.state.imageSel &&
      !this.state.sideSel
    )
      return;
    trace.mark("ui", "ui:selection", { count: 0 });
    this.setSelectionTarget({ kind: "none" });
    this.state.editingId = null;
    this.notify();
  }

  /** Select the IMAGE of a node, remembering WHICH slot was clicked so
   *  Backspace/Delete removes exactly that one (exclusive: clears every
   *  other selection). */
  selectImage(nodeId: string, slot: ImageSlot = "top"): void {
    this.commitDraftOnLeave();
    trace.mark("ui", "ui:selection", { image: true, slot });
    // Exclusive means exclusive: a cell selection left behind here made the
    // next Delete remove that old gallery cell instead of this image.
    this.setSelectionTarget({ kind: "image", nodeId, slot });
    this.state.editingId = null;
    this.state.pendingInsert = null;
    this.notify();
  }

  /**
   * Select ONE CELL of a gallery topic (T25): the ring the canvas draws, and
   * the thing Delete and the arrow keys then act on.
   *
   * The topic stays selected, which is the one way this differs from
   * `selectImage` — see `gallerySel` for why. An index outside the grid is
   * refused rather than stored: every consumer would otherwise have to
   * re-check it, and the one that forgot would edit the wrong picture.
   */
  selectGalleryCell(nodeId: string, index: number): void {
    const items = this.model.node(nodeId)?.style.gallery?.items;
    if (!items || index < 0 || index >= items.length) return;
    this.commitDraftOnLeave();
    trace.mark("ui", "ui:selection", { galleryCell: true, index });
    this.setSelectionTarget({ kind: "nodes", ids: [nodeId], cell: { nodeId, index } });
    this.state.editingId = null;
    this.state.pendingInsert = null;
    this.notify();
  }

  /** Step out of a cell back to its topic, which stays selected — Escape.
   *  Distinct from `clearSelection`: leaving the grid should not also leave
   *  the topic, or Escape would cost the Inspector panel as well. */
  clearGalleryCell(): void {
    if (!this.state.gallerySel) return;
    this.state.gallerySel = null;
    this.notify();
  }

  /**
   * Move the cell selection one step (T25). Left/Right walk the paint order;
   * Up/Down step a whole ROW, using the grid's own column count so the
   * movement matches what is on screen rather than the order in the array.
   *
   * Walking off an end stops instead of wrapping. The grid is a picture, not a
   * list: a jump from the last cell back to the first reads as the selection
   * being lost, and there is nothing off the end to go to anyway.
   */
  navigateGalleryCell(dir: "up" | "down" | "left" | "right"): void {
    const sel = this.state.gallerySel;
    if (!sel) return;
    const node = this.model.node(sel.nodeId);
    const ext = node ? galleryExtent(node) : null;
    if (!node || !ext) return;
    const step = dir === "left" ? -1 : dir === "right" ? 1 : dir === "up" ? -ext.cols : ext.cols;
    const next = ext.masonry ? neighborTile(node.style.gallery!.items, sel.index, dir) ?? -1 : sel.index + step;
    if (next < 0 || next >= ext.count) return;
    trace.mark("ui", "ui:selection", { galleryCell: true, index: next });
    this.state.gallerySel = { nodeId: sel.nodeId, index: next };
    this.notify();
  }

  /**
   * Delete the SELECTED cell (Backspace/Delete with a cell selected): it
   * leaves the grid, the topic stays, and so does the picture — the
   * attachment card may be shared and `gcOrphans` is the collector. The same
   * rule `deleteSelectedImage` follows for the edge slots.
   *
   * The selection then lands on whatever slid into the gap, so a run of
   * Deletes clears a grid from a point rather than stopping after one.
   */
  deleteSelectedGalleryCell(): void {
    const sel = this.state.gallerySel;
    if (!sel) return;
    const items = this.model.node(sel.nodeId)?.style.gallery?.items ?? [];
    if (sel.index < 0 || sel.index >= items.length) {
      // A stale index — undo, or another session, moved the grid under the
      // selection. Drop the selection rather than removing whatever happens
      // to sit at that index now.
      this.state.gallerySel = null;
      this.notify();
      return;
    }
    this.removeGalleryItem(sel.nodeId, sel.index);
    const left = this.model.node(sel.nodeId)?.style.gallery?.items.length ?? 0;
    this.state.gallerySel = left === 0 ? null : { nodeId: sel.nodeId, index: Math.min(sel.index, left - 1) };
    this.notify();
  }

  get selectionNode(): MindNode | null {
    const id = this.state.selection[this.state.selection.length - 1];
    return id ? this.model.node(id) ?? null : null;
  }

  // -------------------------------------------------------------------------
  // Text editing
  // -------------------------------------------------------------------------

  startEdit(id: string): void {
    trace.edit("start", id);
    this.commitDraftOnLeave();
    const node = this.model.node(id);
    if (!node) return;
    // A code topic is read-only by design (T22) and a gallery topic's body
    // is pictures (T25): mounting the Lexical overlay would be a second
    // renderer over the source, and the §3 parity contract exists precisely
    // because two renderers over one title drift. The refusal still selects
    // the topic, so the double-click shows what it acted on; a mute return
    // would be indistinguishable from a defect (§4bis). A CHART is the
    // exception: its title is a heading over a fixed board, and the overlay
    // sits above the board exactly as it sits above any topic's images.
    if (node.style.code || (node.style.gallery && !node.style.gallery.chart) || node.style.freeform || node.style.titleAt) {
      this.setSelectionTarget({ kind: "nodes", ids: [id] });
      this.state.editingId = null;
      this.state.pendingInsert = null;
      const why = node.style.freeform ? "double click the canvas to add text" : node.style.code ? "code topic is read-only" : node.style.titleAt ? "a top/bottom label is renamed in the Inspector" : "gallery topic is a grid of pictures";
      return trace.ignored("edit:start", why, { nodeId: id });
    }
    this.setSelectionTarget({ kind: "nodes", ids: [id] });
    this.state.editingId = id;
    this.state.pendingInsert = null;
    this.editOriginal = { title: node.title, titleRuns: node.titleRuns };
    // Seed the draft with the current title so layout keeps measuring the
    // node at its current size until the editor reports its first change.
    this.applyDraftRuns(id, nodeRuns(node.title, node.titleRuns), false);
    this.notify();
  }

  /**
   * XMind-style type/paste-to-edit: a printable character (or pasted text)
   * with a topic selected starts editing it with that content. The editor
   * consumes the pending insert on mount, replacing the previous title.
   */
  typeToEdit(text: string): void {
    this.commitDraftOnLeave();
    const node = this.selectionNode;
    if (!node) return;
    // Same refusal as startEdit: a code topic never enters the editor, not
    // even through type/paste-to-edit (T22), and neither does a gallery
    // topic, whose body is pictures (T25) — unless it is a chart, whose
    // title is edited like any other (see startEdit). With one of a chart's
    // boxes selected the box is the target, and typing is not a rename.
    if (this.state.gallerySel) return trace.ignored("paste-to-edit:trigger", "a gallery cell is selected", { nodeId: node.id });
    if (node.style.code || (node.style.gallery && !node.style.gallery.chart) || node.style.freeform || node.style.titleAt) {
      const why = node.style.freeform ? "double click the canvas to add text" : node.style.code ? "code topic is read-only" : node.style.titleAt ? "a top/bottom label is renamed in the Inspector" : "gallery topic is a grid of pictures";
      return trace.ignored("paste-to-edit:trigger", why, { nodeId: node.id });
    }
    trace.applied("paste-to-edit:trigger", {
      nodeId: node.id,
      chars: text.length,
      lines: text.split(/\r\n|\r|\n/).length,
      firstLine: text.split(/\n/)[0]?.slice(0, 40) ?? "",
    });
    this.state.selection = [node.id];
    this.state.editingId = node.id;
    this.state.pendingInsert = text;
    this.editOriginal = { title: node.title, titleRuns: node.titleRuns };
    this.applyDraftRuns(node.id, nodeRuns(node.title, node.titleRuns), false);
    this.notify();
  }

  /** The Lexical overlay calls this on mount to pick up the pending type/paste text. */
  consumePendingInsert(): string | null {
    const v = this.state.pendingInsert;
    this.state.pendingInsert = null;
    return v;
  }

  /**
   * Buffer an extra character while the type-to-edit editor is still
   * mounting (pendingInsert not yet consumed). Without this, fast typists
   * lose the keystrokes between typeToEdit() and the editor appearing:
   * the shortcut handler sees editingId set and drops them.
   */
  appendPendingInsert(ch: string): boolean {
    if (this.state.pendingInsert === null) return false;
    this.state.pendingInsert += ch;
    this.notify();
    return true;
  }

  /** Plain-text shim (Inspector/Outliner/tests): a single unstyled run. */
  setEditingDraft(text: string | null): void {
    if (text === null) {
      this.editingDraftRuns = null;
      return;
    }
    this.setEditingDraftRuns(plainToRuns(text));
  }

  /**
   * The Lexical overlay reports its live content as TextRuns on every
   * change. The draft is applied to the node ephemerally (no op, no history)
   * so the debounced layout and the canvas repaint track the text live.
   */
  setEditingDraftRuns(runs: TextRun[]): void {
    const id = this.state.editingId;
    if (!id) return;
    this.applyDraftRuns(id, runs, true);
  }

  /** Apply the draft runs to the node (ephemeral) and schedule live layout. */
  private applyDraftRuns(id: string, runs: TextRun[], notify: boolean): void {
    const node = this.model.node(id);
    if (!node) return;
    const clean = normalizeRuns(runs);
    this.editingDraftRuns = clean;
    if (clean.length > 0) {
      node.title = runsToPlain(clean);
      node.titleRuns = clean;
    } else {
      node.title = "";
      node.titleRuns = [];
    }
    if (notify) {
      this.scheduleLayout(false);
      this.notify();
    }
  }

  private restoreOriginal(node: MindNode, original: { title: string; titleRuns?: TextRun[] } | null): void {
    if (!original) return;
    node.title = original.title;
    if (original.titleRuns) node.titleRuns = original.titleRuns.map((r) => ({ ...r }));
    else delete node.titleRuns;
  }

  /**
   * Commit the in-progress edit as a real setTitle op. Selection changes
   * commit the draft too, so clicking away (pointerdown runs before blur)
   * never loses typed text. Undo restores the pre-edit title exactly.
   */
  commitEdit(): void {
    const id = this.state.editingId;
    const runs = this.editingDraftRuns;
    // listItems is the decisive number: how many pasted items carry listIndent
    // when the edit is committed. 0 here means the structure never survived
    // the seed→editor round trip, however many markers the source had.
    trace.edit("commit", id ?? undefined, {
      runs: runs?.length ?? -1,
      listItems: runs ? runs.filter((r) => r.listIndent !== undefined).length : -1,
      plainLen: runs ? runsToPlain(runs).length : -1,
    });
    trace.mark("ui", "ui:input-change", { nodeId: id ?? null, chars: runs ? runsToPlain(runs).length : 0 });
    const original = this.editOriginal;
    this.state.editingId = null;
    this.editingDraftRuns = null;
    this.editOriginal = null;
    this.state.pendingInsert = null;
    if (!id || runs === null || !original) return;
    const node = this.model.node(id);
    if (!node) return;
    const clean = trimRuns(runs);
    // An empty topic STAYS, and empty is a value it can hold.
    //
    // Clearing the text used to delete the topic, which made retyping a title
    // destroy the thing being retyped — position, styling, children's parent —
    // and left no way to leave a topic deliberately blank. Emptiness is now a
    // state the renderer draws a hint over; Delete is what removes topics.
    const plain = runsToPlain(clean);
    // Empty before and after is no change: "no runs" against "one empty run"
    // used to leave an undo step that did nothing.
    if (plain !== original.title || (plain !== "" && !runsEqual(clean, original.titleRuns))) {
      // A long text (a paste, mostly) would make a narrow tower: the box gets
      // a reading width in the same history entry as the text.
      const width = plain.length > original.title.length ? this.fittedTextWidth({ ...node, title: plain, titleRuns: clean }) : null;
      this.execOps([
        makeOp<Op & { type: "setTitle" }>("setTitle", {
          id,
          title: plain,
          prev: original.title,
          titleRuns: clean,
          prevRuns: original.titleRuns,
        }),
        ...(width ? [makeOp<Op & { type: "setStyle" }>("setStyle", { id, style: { ...node.style, width }, prev: node.style })] : []),
      ]);
      if (width) trace.applied("text:fit-width", { id, width, chars: plain.length });
      // Settle NOW instead of 30ms from now. execOps schedules the layout on a
      // debounce, which is right while the user types — it coalesces a burst of
      // keystrokes — but a commit is a single discrete event with no burst to
      // absorb, and the wait buys one painted frame showing the new text at the
      // old geometry. A trace of a 2941-character title measured the gap at
      // 30.3–31.7ms across eight ops, with a render landing inside it.
      this.settleLayoutNow();
    } else {
      // unchanged -> drop the ephemeral patch, nothing to record
      this.restoreOriginal(node, original);
      this.notify();
    }
  }

  /**
   * A width that lays a LONG text out as a page rather than a tower, or null
   * when the box is fine as it is. A long paste used to land in a box 120-280
   * px wide and thousands tall, and had to be widened by hand every time.
   *
   * Only widens, never narrows, and only past FIT_MIN_CHARS characters (a
   * short title keeps its box). The width is the smallest one, in steps of
   * FIT_STEP up to FIT_MAX_W, at which the box is landscape (h ≤ FIT_ASPECT·w);
   * text made of short lines (a list) never gets there, so it gets the
   * smallest width that is as short as the widest one: wide enough for its
   * longest line, no wider. Code, canvases, pictures and galleries keep theirs.
   */
  private fittedTextWidth(node: MindNode): number | null {
    const s = node.style;
    if (node.title.length < FIT_MIN_CHARS || s.code || s.freeform || s.gallery || s.chartNote || isBarePicture(node)) return null;
    const resolve = imageResolver(this.sheet);
    const sizeAt = (w?: number): { w: number; h: number } => measureNode({ ...node, style: { ...s, width: w } }, this.measurer, resolve);
    const now = sizeAt(s.width);
    if (now.h <= now.w * FIT_ASPECT) return null;
    const lo = Math.max(now.w, MIN_TOPIC_W);
    if (lo >= FIT_MAX_W) return null;
    const steps = Math.floor((FIT_MAX_W - lo) / FIT_STEP);
    const widthAt = (i: number): number => (i >= steps ? FIT_MAX_W : Math.round(lo + i * FIT_STEP));
    // Height only falls as the box widens, so both searches are bisections.
    const smallest = (ok: (w: number, h: number) => boolean): number | null => {
      let a = 1, b = steps, found: number | null = null;
      while (a <= b) {
        const mid = (a + b) >> 1, w = widthAt(mid), h = sizeAt(w).h;
        if (ok(w, h)) { found = w; b = mid - 1; } else a = mid + 1;
      }
      return found;
    };
    const landscape = smallest((w, h) => h <= w * FIT_ASPECT);
    if (landscape) return landscape;
    const shortest = sizeAt(FIT_MAX_W).h;
    if (shortest >= now.h) return null; // widening buys nothing (short lines)
    return smallest((_w, h) => h <= shortest);
  }

  /**
   * Apply the in-progress edit (setTitle) WITHOUT closing the editor. Ctrl+S
   * while typing therefore saves the current text and keeps editing.
   */
  private commitDraftKeepEditing(): void {
    const id = this.state.editingId;
    const runs = this.editingDraftRuns;
    const original = this.editOriginal;
    if (!id || runs === null || !original) return;
    const node = this.model.node(id);
    if (!node) return;
    const clean = trimRuns(runs);
    if (isEmptyRuns(clean)) return;
    const plain = runsToPlain(clean);
    if (plain === original.title && runsEqual(clean, original.titleRuns)) return;
    this.execOps([
      makeOp<Op & { type: "setTitle" }>("setTitle", {
        id,
        title: plain,
        prev: original.title,
        titleRuns: clean,
        prevRuns: original.titleRuns,
      }),
    ]);
    // The committed state is now the baseline for any further Ctrl+S.
    this.editOriginal = { title: plain, titleRuns: clean };
  }

  /** Commit the draft when the selection/editing context is about to change. */
  private commitDraftOnLeave(): void {
    if (this.state.editingId !== null) this.commitEdit();
    else {
      this.editingDraftRuns = null;
      this.editOriginal = null;
      this.state.pendingInsert = null;
    }
  }

  cancelEdit(): void {
    trace.edit("cancel", this.state.editingId ?? undefined);
    const id = this.state.editingId;
    const original = this.editOriginal;
    this.state.editingId = null;
    this.editingDraftRuns = null;
    this.editOriginal = null;
    this.state.pendingInsert = null;
    if (id) {
      const node = this.model.node(id);
      if (!node) return;
      this.restoreOriginal(node, original);
      // Escaping out of a topic no longer removes it. That rule existed to
      // tidy up a topic created by accident, but now that a new topic is born
      // empty by design it would delete every one of them the moment the
      // editor was dismissed.
      this.notify();
    }
  }

  // -------------------------------------------------------------------------
  // Structure commands (Enter / Tab / Shift+Tab ...)
  // -------------------------------------------------------------------------

  /**
   * Empty. A new topic carries no text at all.
   *
   * It used to be born holding "Subtopic 1", which is real content: it saved,
   * it exported, it had to be selected and deleted before writing anything,
   * every single time. What the user needs there is a HINT, and a hint belongs
   * to the view — the renderer draws one over an empty topic and it vanishes
   * at the first keystroke without ever entering the document.
   */
  private defaultTopicTitle(): string {
    return "";
  }

  /**
   * Drops fills that are indistinguishable from the system's old stamps.
   * Documents used to be born carrying the palette colour stamped into
   * style.fill (main topics vivid, their children the soft tint) — and once a
   * colour sits in style.fill it wins over every rule in resolveFill, so a map
   * rooted in a colour the user chose kept its children stuck in the palette
   * default (red for the first branch) no matter what the parent wore. A fill
   * that still equals the palette default at the node's current depth is a
   * stamp, not a choice: dropping it lets resolveFill decide — the same
   * default for uncoloured branches, the inherited hue under a coloured one.
   * A colour the user actually picked never equals a default and survives.
   */
  /**
   * "group" was a placeholder title every group was born with and that
   * nothing displayed. Titles are drawn now (G2), so the placeholder would
   * suddenly tag every old group with the word "group": it is dropped on
   * open, a title the user actually typed is kept.
   */
  private dropGroupPlaceholders(sheet: Sheet): void {
    for (const g of sheet.boundaries) if (g.label === "group") delete g.label;
  }

  private normalizeBranchColors(sheet: Sheet): void {
    const root = sheet.nodes[sheet.rootNodeId];
    if (!root) return;
    // Mirrors the renderer's depthOf and branchIndex, with a capped walk: a
    // cycle or a broken parent must terminate instead of looping forever.
    const depthOf = (id: string): number => {
      let d = 0;
      let cur: string | null = id;
      while (cur && cur !== sheet.rootNodeId && d < 64) {
        cur = sheet.nodes[cur]?.parentId ?? null;
        d++;
      }
      return cur === sheet.rootNodeId ? d : 3;
    };
    const branchIndex = (id: string): number => {
      let cur: string | null = id;
      let prev: string | null = null;
      let hops = 0;
      while (cur && cur !== sheet.rootNodeId && hops < 64) {
        prev = cur;
        cur = sheet.nodes[cur]?.parentId ?? null;
        hops++;
      }
      const index = prev ? root.childrenIds.indexOf(prev) : -1;
      return (index >= 0 ? index : 0) % THEMES.light.branch.length;
    };
    // Every theme's palette counts as a stamp: a document saved under one
    // theme must normalize identically under another. The vivid `branch`
    // colours are shared, but `branchSoft` differs per theme (dark tints the
    // children), so a single theme's list would miss half the stamps.
    const palettes = Object.values(THEMES);
    for (const id of Object.keys(sheet.nodes)) {
      const n = sheet.nodes[id];
      if (!n || id === root.id || !n.style.fill) continue;
      const depth = depthOf(id);
      // depth 1 or 2 implies the walk reached the root, so branchIndex is safe.
      if (depth !== 1 && depth !== 2) continue;
      const bi = branchIndex(id);
      const stamp = depth === 1
        ? palettes.some((t) => t.branch[bi] === n.style.fill)
        : palettes.some((t) => t.branchSoft[bi] === n.style.fill);
      if (stamp) delete n.style.fill;
    }
    // Freeform boards were born with fill "#ffffff" stamped into the style.
    // That stamp beat the theme, so a board stayed a white slab on a dark map.
    // Strip it only while the node still wears the rest of the old system
    // default, so a fill the user actually chose survives.
    for (const n of Object.values(sheet.nodes)) {
      if (!n.style.freeform || n.style.fill !== "#ffffff") continue;
      if (n.style.stroke !== "#94a3b8" || (n.style.borderWidth ?? 1) !== 1) continue;
      delete n.style.fill;
    }
  }

  /**
   * Which side of the root a topic sits on, by the same rule the layout uses
   * (`childSide` in `src/layout/mindmap.ts`): compare box centres, not corners.
   *
   * Only `mindmap` has two sides — every other structure stacks one way, and
   * freeform has no layout at all — so callers ask for this only there.
   */
  private sideOfRoot(node: MindNode): -1 | 1 {
    const root = this.model.rootNode;
    if (!root || root.id === node.id) return 1;
    const rootCx = root.position.x + measureNode(root, this.measurer, imageResolver(this.sheet)).w / 2;
    const nodeCx = node.position.x + measureNode(node, this.measurer, imageResolver(this.sheet)).w / 2;
    return nodeCx >= rootCx ? 1 : -1;
  }

  private createNodePosition(parent: MindNode): { x: number; y: number; manual: boolean } {
    const base = parent.position;
    if (parent.style.freeform || freeformOwner(this.sheet, parent.id)) return { x: base.x + 24, y: base.y + 60, manual: false };
    const st = this.sheet.structure;
    const pSize = measureNode(parent, this.measurer, imageResolver(this.sheet));
    const estimatedW = 140;
    const central = parent.type === "central";
    const levelGap = central ? LEVEL_GAP_ROOT : LEVEL_GAP;
    const siblingGap = central ? SIBLING_GAP_ROOT : SIBLING_GAP;
    const offsetX = central ? pSize.w / 2 + levelGap + estimatedW / 2 + 20 : pSize.w / 2 + levelGap + estimatedW / 2 + 10;
    const offsetY = central ? parent.childrenIds.length * (pSize.h + siblingGap) - (parent.childrenIds.length > 0 ? pSize.h / 2 : 0) : parent.childrenIds.length * (pSize.h + siblingGap);
    // Mirror the offset on a left-hand branch, or the topic is born on the far
    // side of its own parent.
    //
    // For an ordinary topic this is cosmetic — it is created `manual: false`,
    // so the next layout pass overwrites x entirely and the branch's side wins.
    // For a SPECIAL node it is the final answer: `insertShape` uses this as the
    // origin the whole template is translated onto, and `remapOps` stamps those
    // topics `manual: true` so the layout never touches them again. An
    // unmirrored origin left every shape and code topic stranded to the right
    // of a left-hand anchor, pointing back across the map.
    const side = st.structureType === "mindmap" ? this.sideOfRoot(parent) : 1;
    return { x: base.x + side * offsetX, y: base.y + offsetY, manual: false };
  }

  createSibling(): void {
    const node = this.selectionNode;
    if (!node) return;
    // Diagram: Enter adds a sibling in the diagram's tree (another Tab child
    // of the shape's tree parent); a shape with no tree parent gets a copy of
    // itself just below. Either way the new shape opens for typing.
    const page = this.diagramPageId();
    if (page && node.parentId === page) {
      const treeParent = this.sheet.relationships.find((r) => r.tree && r.toId === node.id)?.fromId;
      let id: string | null = null;
      if (treeParent && this.model.node(treeParent)?.parentId === page) id = this.diagramTab(treeParent, node.id);
      else {
        id = this.diagramShapeBelow(node);
      }
      if (id) this.startEdit(id);
      return;
    }
    if (page && this.inDiagramContainer(node)) {
      this.startEdit(this.diagramShapeBelow(node));
      return;
    }
    if (node.type === "central") return this.createChild();
    if (!node.parentId) {
      this.toast("Floating topics have no siblings");
      return;
    }
    const parent = this.model.requireNode(node.parentId);
    const index = parent.childrenIds.indexOf(node.id) + 1;
    const type: NodeType = parent.type === "central" ? "main" : "subtopic";
    const id = uid("n");
    const position = this.createNodePosition(type === "main" ? parent : node);
    this.execOps([makeOp<Op & { type: "createNode" }>("createNode", { id, nodeType: type, parentId: parent.id, index, title: this.defaultTopicTitle(), position })]);
    // The layout must settle BEFORE the editor opens, or the overlay would
    // mount on the provisional position and the topic would appear to jump.
    this.settleLayoutNow();
    this.startEdit(id);
  }

  /** Diagram: a shape lying directly in a container of the page (a nested canvas). */
  private inDiagramContainer(node: MindNode): boolean {
    const page = this.diagramPageId();
    return !!page && !!node.parentId && node.parentId !== page && !!this.model.node(node.parentId)?.style.freeform;
  }

  /**
   * The first free place for a w x h box in canvas `canvasId`, straight down
   * from the local point (x, y): below whatever shapes already stand there.
   * Frames do not count — things are meant to stand inside them.
   */
  private freeSlotBelow(canvasId: string, x: number, y: number, w: number, h: number): { x: number; y: number } {
    const resolve = imageResolver(this.sheet);
    const boxes = this.model.requireNode(canvasId).childrenIds.flatMap((cid, index) => {
      const c = this.model.requireNode(cid);
      return c.style.frame ? [] : [{ ...freeformOffset(c, index), ...measureNode(c, this.measurer, resolve) }];
    }).filter((b) => b.x < x + w && b.x + b.w > x).sort((a, b) => a.y - b.y);
    // Top to bottom, so one pass is enough: y only ever grows.
    for (const b of boxes) if (b.y < y + h && b.y + b.h > y) y = b.y + b.h + DIAGRAM_SIBLING;
    return { x, y };
  }

  /** Diagram: Enter on a shape with no Tab parent: an empty shape like it, in the first free place below. */
  private diagramShapeBelow(node: MindNode): string {
    const canvas = this.model.requireNode(node.parentId!);
    const id = uid("n");
    const style = this.diagramChildStyle(node);
    const resolve = imageResolver(this.sheet);
    const at = freeformOffset(node, canvas.childrenIds.indexOf(node.id));
    const size = measureNode({ ...node, id, title: "", titleRuns: [{ text: "" }], style, childrenIds: [] } as MindNode, this.measurer, resolve);
    const slot = this.freeSlotBelow(canvas.id, at.x, at.y + measureNode(node, this.measurer, resolve).h + DIAGRAM_SIBLING, size.w, size.h);
    this.execOps([makeOp<Op & { type: "createNode" }>("createNode", {
      id, nodeType: "subtopic", parentId: canvas.id, index: canvas.childrenIds.length,
      title: "", titleRuns: [{ text: "" }],
      style: { ...style, freeformPosition: slot },
      position: { x: canvas.position.x + slot.x, y: canvas.position.y + slot.y, manual: false },
    })]);
    this.settleLayoutNow();
    return id;
  }

  /**
   * Diagram: Tab on a shape inside a container: a new shape to its right, in
   * the same container, joined by an ordinary arrow. The Tab tree and its
   * layout belong to the page only, so this shape can be moved by hand.
   */
  private diagramContainerChild(node: MindNode): string {
    const canvas = this.model.requireNode(node.parentId!);
    const id = uid("n");
    const style = this.diagramTabChildStyle(1);
    const { w, h } = FREEFORM_SHAPE_SIZES.rect;
    const at = freeformOffset(node, canvas.childrenIds.indexOf(node.id));
    const size = measureNode(node, this.measurer, imageResolver(this.sheet));
    const minY = FREEFORM_HEADER;
    const slot = this.freeSlotBelow(canvas.id, at.x + size.w + DIAGRAM_LEVEL, Math.max(minY, Math.round(at.y + size.h / 2 - h / 2)), w, h);
    this.execOps([
      makeOp<Op & { type: "createNode" }>("createNode", {
        id, nodeType: "subtopic", parentId: canvas.id, index: canvas.childrenIds.length,
        title: "", titleRuns: [{ text: "" }],
        style: { ...style, freeformPosition: slot },
        position: { x: canvas.position.x + slot.x, y: canvas.position.y + slot.y, manual: false },
      }),
      makeOp<Op & { type: "createRelationship" }>("createRelationship", {
        relationship: {
          id: uid("rel"), fromId: node.id, toId: id,
          connector: "elbow", lineStyle: "solid", endArrow: "triangle",
          fromAnchor: { x: 1, y: 0.5 }, toAnchor: { x: 0, y: 0.5 },
        },
      }),
    ]);
    this.settleLayoutNow();
    return id;
  }

  /**
   * Diagram: the style a Tab child copies from its parent shape — outline,
   * size, border, colours, text size — so it is the same kind of shape, and
   * starts empty, like a draw.io clone. Position and pin are not copied.
   */
  private diagramChildStyle(parent: MindNode): Style {
    const s = parent.style;
    // A special node (a canvas, chart, gallery, code block, picture) is not a
    // shape to clone: copying it gave a 720x480 box under a canvas and an
    // invisible shapeless topic under a chart. Its child is a plain shape.
    if (s.freeform || s.gallery || s.code || s.chartNote || isBarePicture(parent)) {
      const { w, h } = FREEFORM_SHAPE_SIZES.rounded;
      return { shape: "rounded", width: w, height: h, borderWidth: 1.5, align: "center" };
    }
    const keep: (keyof Style)[] = ["shape", "width", "height", "borderWidth", "borderStyle", "stroke", "fill", "textColor", "cornerRadius", "fontSize", "fontWeight", "fontFamily", "align", "titleAt", "freeTransform"];
    const out: Style = {};
    for (const k of keep) if (s[k] !== undefined) (out as Record<string, unknown>)[k] = s[k];
    return out;
  }

  /**
   * Diagram: the look of a shape Tab creates, by its depth in the Tab tree
   * (the top shape is 0). Children (1) are rectangles, grandchildren and
   * deeper are plain text, whatever the parent looks like. It is only the
   * starting look: a shape the user restyles keeps what they chose.
   */
  private diagramTabChildStyle(depth: number): Style {
    if (depth <= 1) {
      const { w, h } = FREEFORM_SHAPE_SIZES.rect;
      return { shape: "rect", width: w, height: h, borderWidth: 1.5, align: "center" };
    }
    return { shape: "none", align: "left" };
  }

  /** Diagram: how many Tab arrows lead from the top of its tree down to `id`. */
  private diagramTreeDepth(id: string): number {
    const idx = this.getDiagramTreeIndex();
    if (!idx) return 0;
    const seen = new Set<string>([id]);
    let depth = 0;
    for (let up = idx.parent.get(id); up && !seen.has(up); up = idx.parent.get(up)) {
      seen.add(up);
      depth++;
    }
    return depth;
  }

  /** The page of the open diagram (its root canvas), or null in a mind map. */
  private diagramPageId(): string | null {
    const id = this.sheet.rootNodeId;
    return isDiagramPage(this.sheet, id) ? id : null;
  }

  /**
   * Diagram: a new shape from the shape bar, centred on the world point, on
   * the page. Selected, not in edit (draw.io drops a blank shape).
   */
  /**
   * Diagram: the paper as it is NOW (the page canvas, always whole pages), in
   * world units. It grows when a shape is dragged past its edge; nothing is
   * ever CREATED outside it. Null outside diagram mode.
   */
  diagramPaperRect(): { x: number; y: number; w: number; h: number } | null {
    const page = this.diagramPageId();
    const n = page ? this.model.node(page) : undefined;
    if (!n) return null;
    return { x: n.position.x, y: n.position.y, w: n.style.width ?? DIAGRAM_PAGE_SIZE.w, h: n.style.height ?? DIAGRAM_PAGE_SIZE.h };
  }

  /** True (and a toast) when a world point is off the paper of a diagram. */
  offDiagramPaper(x: number, y: number, why = "create"): boolean {
    const r = this.diagramPaperRect();
    if (!r || (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h)) return false;
    this.toast("Outside the paper — new shapes go on the page");
    trace.ignored(`diagram:${why}`, "point outside the paper", { x: Math.round(x), y: Math.round(y) });
    return true;
  }

  /** A world point moved onto the paper (a click-to-add at a view centre that is off it). */
  clampToDiagramPaper(x: number, y: number, margin = 60): { x: number; y: number } {
    const r = this.diagramPaperRect();
    if (!r) return { x, y };
    const m = Math.min(margin, r.w / 2, r.h / 2);
    return { x: Math.min(Math.max(x, r.x + m), r.x + r.w - m), y: Math.min(Math.max(y, r.y + m), r.y + r.h - m) };
  }

  setPointerScreen(p: { x: number; y: number; w: number; h: number } | null): void {
    this.pointerScreen = p;
  }

  /** The pointer in world units now (the camera may have moved since), or null when it is off the canvas. */
  pointerWorld(): { x: number; y: number } | null {
    const p = this.pointerScreen;
    return p ? screenToWorld(this.state.camera, p.w, p.h, p.x, p.y) : null;
  }

  /** The pointer, when it is over the box of canvas `id` (its world rect). */
  private pointerIn(id: string): { x: number; y: number } | null {
    const at = this.pointerWorld(), n = this.model.node(id);
    if (!at || !n) return null;
    const w = n.style.width ?? 0, h = n.style.height ?? 0;
    return at.x >= n.position.x && at.x <= n.position.x + w && at.y >= n.position.y && at.y <= n.position.y + h ? at : null;
  }

  createDiagramShape(shape: FreeformShape, x: number, y: number): string | null {
    const page = this.diagramPageId();
    if (!page) return null;
    if (this.offDiagramPaper(x, y, "palette")) return null;
    const id = this.createFreeformItem(page, x, y, "", undefined, shape);
    if (id) this.select(id);
    return id;
  }

  /**
   * Diagram: where the tree under `rootId` goes (page-local positions, for
   * every non-pinned shape that has to move). The tree is the `tree` arrows;
   * each level is one column centred on its parent, DIAGRAM_LEVEL apart, the
   * siblings DIAGRAM_SIBLING apart. `extra` adds a shape not created yet (Tab).
   */
  private invalidateDiagramCaches(): void {
    this.diagramTreeIdx = null;
    this.diagramBoundsCache = null;
  }

  /** Lazily built, incrementally maintained Tab-tree adjacency index for the diagram page. */
  private getDiagramTreeIndex(): {
    sheet: Sheet;
    pageId: string;
    children: Map<string, string[]>;
    parent: Map<string, string>;
    inTree: Set<string>;
  } | null {
    const page = this.diagramPageId();
    if (!page) return null;
    if (this.diagramTreeIdx && this.diagramTreeIdx.sheet === this.sheet && this.diagramTreeIdx.pageId === page) {
      return this.diagramTreeIdx;
    }
    const children = new Map<string, string[]>();
    const parent = new Map<string, string>();
    const inTree = new Set<string>();
    for (const r of this.sheet.relationships) {
      if (!r.tree) continue;
      inTree.add(r.fromId);
      inTree.add(r.toId);
      if (this.sheet.nodes[r.toId]?.parentId === page) {
        let list = children.get(r.fromId);
        if (!list) {
          list = [];
          children.set(r.fromId, list);
        }
        list.push(r.toId);
      }
      if (this.sheet.nodes[r.fromId]?.parentId === page && !parent.has(r.toId)) {
        parent.set(r.toId, r.fromId);
      }
    }
    this.diagramTreeIdx = { sheet: this.sheet, pageId: page, children, parent, inTree };
    return this.diagramTreeIdx;
  }

  /** Incrementally update diagramTreeIdx when an op mutates tree relationships or page membership. */
  private applyOpToDiagramTreeIndex(op: Op): void {
    const idx = this.diagramTreeIdx;
    if (!idx || idx.sheet !== this.sheet) return;
    if (op.type === "createRelationship") {
      if (!op.relationship.tree) return;
      // Put in the middle of the list, not at its end: rebuild in order.
      if (op.index !== undefined) { this.diagramTreeIdx = null; return; }
      const r = op.relationship;
      idx.inTree.add(r.fromId);
      idx.inTree.add(r.toId);
      if (this.sheet.nodes[r.toId]?.parentId === idx.pageId) {
        let list = idx.children.get(r.fromId);
        if (!list) {
          list = [];
          idx.children.set(r.fromId, list);
        }
        list.push(r.toId);
      }
      if (this.sheet.nodes[r.fromId]?.parentId === idx.pageId && !idx.parent.has(r.toId)) {
        idx.parent.set(r.toId, r.fromId);
      }
    } else if (op.type === "deleteRelationship") {
      if (!op.relationship.tree) return;
      // Rebuild lazily on next access so inTree/duplicate-parent edge cases stay exact.
      this.diagramTreeIdx = null;
    } else if (op.type === "setRelationship") {
      if (op.relationship.tree || op.prev.tree) this.diagramTreeIdx = null;
    } else if (op.type === "deleteNode") {
      if (idx.inTree.has(op.id)) this.diagramTreeIdx = null;
    } else if (op.type === "moveNode") {
      if (idx.inTree.has(op.id) && (op.fromParentId === idx.pageId || op.toParentId === idx.pageId)) {
        this.diagramTreeIdx = null;
      }
    }
  }

  private diagramTreePositions(
    rootId: string,
    extra?: { id: string; size: { w: number; h: number }; kids: (id: string) => string[] },
  ): Map<string, { x: number; y: number }> {
    const resolve = imageResolver(this.sheet);
    const sizeOf = (nid: string): { w: number; h: number } =>
      extra && nid === extra.id ? extra.size : measureNode(this.model.requireNode(nid), this.measurer, resolve);
    const idx = extra?.kids ? null : this.getDiagramTreeIndex();
    const rawKids = extra?.kids ?? ((nid: string): string[] => idx?.children.get(nid) ?? []);
    // Each shape belongs to ONE column: the first parent that reaches it
    // breadth-first. Duplicate Tab parents (a DAG from reconnected arrows)
    // and loops used to count it twice and miscentre the column.
    const owner = new Map<string, string>([[rootId, ""]]);
    for (let q = [rootId], i = 0; i < q.length && i < 100000; i++) {
      for (const k of rawKids(q[i])) {
        if (owner.has(k)) continue;
        owner.set(k, q[i]);
        q.push(k);
      }
    }
    const kidsOf = (nid: string): string[] => rawKids(nid).filter((k, i, all) => owner.get(k) === nid && all.indexOf(k) === i);
    // Every Tab child takes its slot: hand-moved "pins" (older documents)
    // no longer exempt a shape from the layout.
    const isPinned = (_k: string): boolean => false;
    const posOf = new Map<string, { x: number; y: number }>();
    const local = (nid: string): { x: number; y: number } =>
      posOf.get(nid) ?? this.model.node(nid)?.style.freeformPosition ?? { x: FREEFORM_PADDING, y: FREEFORM_HEADER + FREEFORM_PADDING };
    const heights = new Map<string, number>();
    // A pinned (hand-moved) child stands where it was put: it takes no room
    // in its parent's column, so no gap is left where it used to be.
    const subtreeH = (nid: string): number => {
      const hit = heights.get(nid);
      if (hit !== undefined) return hit;
      heights.set(nid, sizeOf(nid).h);
      const kids = kidsOf(nid).filter((k) => !isPinned(k));
      const col = kids.reduce((a, k) => a + subtreeH(k), 0) + DIAGRAM_SIBLING * Math.max(0, kids.length - 1);
      const h = Math.max(sizeOf(nid).h, col);
      heights.set(nid, h);
      return h;
    };
    const place = (nid: string): void => {
      const at = local(nid), sz = sizeOf(nid);
      const kids = kidsOf(nid);
      const col = kids.filter((k) => !isPinned(k));
      const total = col.reduce((a, k) => a + subtreeH(k), 0) + DIAGRAM_SIBLING * Math.max(0, col.length - 1);
      let y = at.y + sz.h / 2 - total / 2;
      for (const k of col) {
        const kh = subtreeH(k), ks = sizeOf(k);
        posOf.set(k, { x: Math.round(at.x + sz.w + DIAGRAM_LEVEL), y: Math.round(y + kh / 2 - ks.h / 2) });
        y += kh + DIAGRAM_SIBLING;
      }
      for (const k of kids) place(k);
    };
    place(rootId);
    return posOf;
  }

  /**
   * A canvas's top-left corner moved by (-dx, -dy) while its items were
   * shifted by (dx, dy) so nothing moved in the world. Arrow bends measured
   * from that corner (waypointOrigin: the canvas holding the arrow's source)
   * shift by the same amount, or every bend would jump.
   */
  private shiftCanvasWaypoints(canvasId: string, dx: number, dy: number, apply: (op: Op) => void): void {
    if (!dx && !dy) return;
    for (const rel of [...this.sheet.relationships]) {
      if (!rel.waypoints?.length) continue;
      if (endpointFreeformOwner(this.sheet, rel.fromId) !== canvasId) continue;
      const next = { ...rel, waypoints: rel.waypoints.map((p) => ({ x: p.x + dx, y: p.y + dy })) };
      apply(makeOp<Op & { type: "setRelationship" }>("setRelationship", { id: rel.id, relationship: next, prev: rel }));
    }
  }

  /**
   * Diagram: the top of the tree `id` belongs to, following the `tree` arrows
   * up between shapes of the page (a loop made by reconnected arrows stops
   * where it closes).
   */
  private diagramTreeTop(id: string): string {
    const idx = this.getDiagramTreeIndex();
    if (!idx) return id;
    const seen = new Set<string>([id]);
    let cur = id;
    for (;;) {
      const up = idx.parent.get(cur);
      if (!up || seen.has(up)) return cur;
      seen.add(up);
      cur = up;
    }
  }

  /**
   * Diagram: see execOps. Children of page shapes become page shapes with a
   * Tab arrow from their old parent (in the parent's child order, at any
   * depth: a pasted outline becomes a tree of shapes); the touched trees are
   * laid out again, and so are the trees of the `retitled` shapes (new text
   * can make a shape taller); page shapes with no position get the view's
   * centre.
   */
  private adoptIntoDiagramPage(
    apply: (op: Op) => void,
    retitled: string[] = [],
    adoptCandidates?: Set<string>,
    noPosCandidates?: Set<string>,
  ): void {
    const page = this.diagramPageId();
    if (!page) return;
    const idx = this.getDiagramTreeIndex();
    const touchedSet = new Set<string>();
    const touched: string[] = [];
    const markTouched = (id: string): void => {
      if (!touchedSet.has(id)) {
        touchedSet.add(id);
        touched.push(id);
      }
    };
    for (const id of retitled) {
      if (this.sheet.nodes[id]?.parentId === page && idx?.inTree.has(id)) markTouched(id);
    }
    const pageNode0 = this.model.requireNode(page);
    const queue: string[] = [];
    if (adoptCandidates) {
      for (const cid of adoptCandidates) {
        const c = this.model.node(cid);
        if (c && c.parentId === page && !c.style.freeform && c.childrenIds.length > 0) queue.push(cid);
      }
    } else {
      for (const cid of pageNode0.childrenIds) {
        const c = this.model.node(cid);
        if (c && !c.style.freeform && c.childrenIds.length > 0) queue.push(cid);
      }
    }
    let guard = 0;
    while (queue.length > 0 && guard < 10000) {
      const parentId = queue.shift()!;
      const parent = this.model.node(parentId);
      if (!parent || parent.parentId !== page || parent.style.freeform || parent.childrenIds.length === 0) continue;
      while (parent.childrenIds.length > 0 && guard < 10000) {
        guard++;
        const pageNode = this.model.requireNode(page);
        const childId = parent.childrenIds[0];
        const child = this.model.requireNode(childId);
        const pAt = parent.style.freeformPosition ?? { x: FREEFORM_PADDING, y: FREEFORM_HEADER + FREEFORM_PADDING };
        apply(makeOp<Op & { type: "moveNode" }>("moveNode", {
          id: childId, fromParentId: parent.id, fromIndex: 0, toParentId: page, toIndex: pageNode.childrenIds.length,
        }));
        const moved = this.model.requireNode(childId);
        apply(makeOp<Op & { type: "setStyle" }>("setStyle", {
          id: childId,
          style: { ...moved.style, freeformPosition: { x: pAt.x + measureNode(parent, this.measurer, imageResolver(this.sheet)).w + DIAGRAM_LEVEL, y: pAt.y } },
          prev: moved.style,
        }));
        apply(makeOp<Op & { type: "createRelationship" }>("createRelationship", {
          relationship: {
            id: uid("rel"), fromId: parent.id, toId: child.id, tree: true,
            connector: "elbow", lineStyle: "solid", endArrow: "triangle",
            fromAnchor: { x: 1, y: 0.5 }, toAnchor: { x: 0, y: 0.5 },
          },
        }));
        markTouched(parent.id);
        if (!moved.style.freeform && moved.childrenIds.length > 0) queue.push(childId);
      }
    }
    // Lay out each touched tree once, from its top: a branch that grew must
    // push its siblings' branches apart, all the way up.
    if (touched.length > 0) {
      const tops = [...new Set(touched.map((t) => this.diagramTreeTop(t)))];
      for (const top of tops) {
        for (const [nid, at] of this.diagramTreePositions(top)) {
          const n = this.model.requireNode(nid);
          const cur = n.style.freeformPosition;
          if (cur && cur.x === at.x && cur.y === at.y) continue;
          apply(makeOp<Op & { type: "setStyle" }>("setStyle", { id: nid, style: { ...n.style, freeformPosition: at }, prev: n.style }));
        }
      }
    }
    // Shapes on the page with no place of their own: the middle of the view.
    const pageNode = this.model.requireNode(page);
    const toCheckPos: Iterable<string> = noPosCandidates ?? pageNode.childrenIds;
    for (const cid of toCheckPos) {
      const c = this.model.node(cid);
      if (!c || c.parentId !== page || c.style.freeformPosition) continue;
      const sz = measureNode(c, this.measurer, imageResolver(this.sheet));
      const cam = this.state.camera;
      apply(makeOp<Op & { type: "setStyle" }>("setStyle", {
        id: cid,
        style: { ...c.style, freeformPosition: { x: Math.round(cam.x - pageNode.position.x - sz.w / 2), y: Math.round(cam.y - pageNode.position.y - sz.h / 2) } },
        prev: c.style,
      }));
    }
  }

  /** Compute the page-local box of one direct child of the diagram page (including any non-freeform descendants). */
  private diagramChildBox(
    childId: string,
    index: number,
    resolve: ReturnType<typeof imageResolver>,
  ): { minX: number; minY: number; maxX: number; maxY: number } | null {
    const child = this.sheet.nodes[childId];
    if (!child) return null;
    const off = freeformOffset(child, index);
    const sz = measureNode(child, this.measurer, resolve);
    let minX = off.x, minY = off.y, maxX = off.x + sz.w, maxY = off.y + sz.h;
    if (!child.style.freeform && child.childrenIds.length > 0) {
      const sub = freeformContentBounds(this.sheet, childId, (n) => measureNode(n, this.measurer, resolve), true);
      if (Number.isFinite(sub.minX)) {
        minX = Math.min(minX, off.x + sub.minX);
        minY = Math.min(minY, off.y + sub.minY);
        maxX = Math.max(maxX, off.x + sub.maxX);
        maxY = Math.max(maxY, off.y + sub.maxY);
      }
    }
    return { minX, minY, maxX, maxY };
  }

  /** Incrementally maintained content bounds of the diagram page. */
  private diagramContentBounds(
    page: string,
    dirtyIds?: Set<string>,
    forceRebuild = false,
  ): { minX: number; minY: number; maxX: number; maxY: number } {
    const node = this.model.requireNode(page);
    const resolve = imageResolver(this.sheet);
    let cache = this.diagramBoundsCache;
    if (!cache || cache.sheet !== this.sheet || cache.pageId !== page || forceRebuild || !dirtyIds) {
      const boxes = new Map<string, { minX: number; minY: number; maxX: number; maxY: number }>();
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      node.childrenIds.forEach((cid, index) => {
        const b = this.diagramChildBox(cid, index, resolve);
        if (!b) return;
        boxes.set(cid, b);
        if (b.minX < minX) minX = b.minX;
        if (b.minY < minY) minY = b.minY;
        if (b.maxX > maxX) maxX = b.maxX;
        if (b.maxY > maxY) maxY = b.maxY;
      });
      cache = { sheet: this.sheet, pageId: page, boxes, minX, minY, maxX, maxY };
      this.diagramBoundsCache = cache;
    } else if (dirtyIds.size > 0) {
      let needRecompute = false;
      for (const cid of dirtyIds) {
        const prev = cache.boxes.get(cid);
        const child = this.sheet.nodes[cid];
        const onPage = !!child && child.parentId === page;
        const wasExtreme =
          !!prev &&
          (prev.minX === cache.minX || prev.minY === cache.minY || prev.maxX === cache.maxX || prev.maxY === cache.maxY);
        if (!onPage) {
          if (prev) {
            cache.boxes.delete(cid);
            if (wasExtreme) needRecompute = true;
          }
          continue;
        }
        // The index only matters for a shape with no place of its own
        // (freeformOffset falls back to a grid slot by index).
        const at = child.style.freeformPosition ? 0 : node.childrenIds.indexOf(cid);
        const b = this.diagramChildBox(cid, at, resolve);
        if (!b) continue;
        cache.boxes.set(cid, b);
        if (
          wasExtreme &&
          ((prev!.minX === cache.minX && b.minX > prev!.minX) ||
            (prev!.minY === cache.minY && b.minY > prev!.minY) ||
            (prev!.maxX === cache.maxX && b.maxX < prev!.maxX) ||
            (prev!.maxY === cache.maxY && b.maxY < prev!.maxY))
        ) {
          needRecompute = true;
        } else {
          if (b.minX < cache.minX) cache.minX = b.minX;
          if (b.minY < cache.minY) cache.minY = b.minY;
          if (b.maxX > cache.maxX) cache.maxX = b.maxX;
          if (b.maxY > cache.maxY) cache.maxY = b.maxY;
        }
      }
      if (needRecompute) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const b of cache.boxes.values()) {
          if (b.minX < minX) minX = b.minX;
          if (b.minY < minY) minY = b.minY;
          if (b.maxX > maxX) maxX = b.maxX;
          if (b.maxY > maxY) maxY = b.maxY;
        }
        cache.minX = minX;
        cache.minY = minY;
        cache.maxX = maxX;
        cache.maxY = maxY;
      }
    }
    let { minX, minY, maxX, maxY } = cache;
    const strokes = inkStrokes(node.style);
    if (strokes.length > 0) {
      for (const stroke of strokes) {
        const b = inkBounds(stroke);
        if (b.minX < minX) minX = b.minX;
        if (b.minY < minY) minY = b.minY;
        if (b.maxX > maxX) maxX = b.maxX;
        if (b.maxY > maxY) maxY = b.maxY;
      }
    }
    return { minX, minY, maxX, maxY };
  }

  /**
   * Diagram: size the page to the whole pages (DIAGRAM_PAGE, on the grid of
   * the first page at the world origin) that its content covers, the first
   * page always included. Grows past any edge and shrinks back when the
   * shapes leave a page (draw.io). The items keep their place in the world.
   */
  private fitDiagramPage(apply: (op: Op) => void, dirtyIds?: Set<string>, forceRebuild = false): void {
    const page = this.diagramPageId();
    if (!page) return;
    const node = this.model.requireNode(page);
    const tight = this.diagramContentBounds(page, dirtyIds, forceRebuild);
    const ox = node.position.x, oy = node.position.y;
    const W = DIAGRAM_PAGE_SIZE.w, H = DIAGRAM_PAGE_SIZE.h;
    let c0 = 0, c1 = 0, r0 = 0, r1 = 0;
    if (Number.isFinite(tight.minX)) {
      // A page is added as soon as a shape crosses into it, like draw.io.
      c0 = Math.min(0, Math.floor((ox + tight.minX) / W));
      c1 = Math.max(0, Math.floor((ox + tight.maxX - 0.01) / W));
      r0 = Math.min(0, Math.floor((oy + tight.minY) / H));
      r1 = Math.max(0, Math.floor((oy + tight.maxY - 0.01) / H));
    }
    const nx = c0 * W, ny = r0 * H, nw = (c1 - c0 + 1) * W, nh = (r1 - r0 + 1) * H;
    const dx = ox - nx, dy = oy - ny;
    if (dx === 0 && dy === 0 && node.style.width === nw && node.style.height === nh) return;
    if (dx || dy) {
      node.childrenIds.forEach((cid, index) => {
        const c = this.model.node(cid);
        if (!c) return;
        const at = freeformOffset(c, index);
        apply(makeOp<Op & { type: "setStyle" }>("setStyle", { id: cid, style: { ...c.style, freeformPosition: { x: at.x + dx, y: at.y + dy } }, prev: c.style }));
      });
      apply(makeOp<Op & { type: "setPosition" }>("setPosition", { id: page, x: nx, y: ny, manual: true, prev: { ...node.position } }));
      this.shiftCanvasWaypoints(page, dx, dy, apply);
      this.diagramBoundsCache = null;
    }
    const cur = this.model.requireNode(page);
    const style: Style = { ...cur.style, width: nw, height: nh };
    if ((dx || dy) && cur.style.ink?.length) style.ink = cur.style.ink.map((st) => ({ ...st, path: st.path.map((v, i) => v + (i % 2 ? dy : dx)) }));
    apply(makeOp<Op & { type: "setStyle" }>("setStyle", { id: page, style, prev: cur.style }));
    trace.applied("diagram:fit-page", { cols: c1 - c0 + 1, rows: r1 - r0 + 1, dx, dy });
  }

  /** Diagram: the shapes Tab grew from `id`, at any depth (they move with it). */
  diagramDescendants(id: string): string[] {
    return this.diagramFollowers(id);
  }

  /**
   * Diagram: whether `childId` may be dragged onto `parentId` to become its
   * Tab child — both shapes of the page, and not onto itself or one of its
   * own descendants (that would make a loop).
   */
  canDiagramReparent(childId: string, parentId: string): boolean {
    const idx = this.getDiagramTreeIndex();
    if (!idx || childId === parentId) return false;
    if (this.model.node(childId)?.parentId !== idx.pageId || this.model.node(parentId)?.parentId !== idx.pageId) return false;
    // A container (a nested canvas) or a frame is a place to DROP a shape
    // into, not a Tab parent: the container drop must win.
    const target = this.model.node(parentId)!.style;
    if (target.freeform || target.frame) return false;
    if (idx.children.get(parentId)?.includes(childId)) return false;
    return !this.diagramFollowers(childId).includes(parentId);
  }

  /**
   * Diagram: a shape dragged onto another one becomes its Tab child, with
   * everything Tab grew from it. Its old Tab arrow goes, a new one comes from
   * the new parent, it joins that parent's column (unpinned), and both trees
   * close up / make room (execOps lays out the trees an arrow left or
   * reached). One history entry.
   */
  diagramReparent(childId: string, parentId: string): boolean {
    if (!this.canDiagramReparent(childId, parentId)) return false;
    const child = this.model.requireNode(childId);
    const old = this.sheet.relationships.filter((r) => r.tree && r.toId === childId);
    const { diagramPinned: _pin, ...unpinned } = child.style;
    this.execOps([
      ...old.map((r) => makeOp<Op & { type: "deleteRelationship" }>("deleteRelationship", { id: r.id, relationship: r })),
      makeOp<Op & { type: "createRelationship" }>("createRelationship", {
        relationship: {
          id: uid("rel"), fromId: parentId, toId: childId, tree: true,
          connector: "elbow", lineStyle: "solid", endArrow: "triangle",
          fromAnchor: { x: 1, y: 0.5 }, toAnchor: { x: 0, y: 0.5 },
        },
      }),
      ...(child.style.diagramPinned ? [makeOp<Op & { type: "setStyle" }>("setStyle", { id: childId, style: unpinned, prev: child.style })] : []),
      // Its pinned descendants rejoin the layout too, or they stay stranded
      // where they were with long arrows across the page.
      ...this.diagramFollowers(childId).flatMap((fid) => {
        const f = this.model.requireNode(fid);
        if (!f.style.diagramPinned) return [];
        const { diagramPinned: _p, ...st } = f.style;
        return [makeOp<Op & { type: "setStyle" }>("setStyle", { id: fid, style: st, prev: f.style })];
      }),
    ]);
    this.settleLayoutNow();
    this.select(childId);
    trace.applied("diagram:reparent", { child: childId, parent: parentId, from: old.map((r) => r.fromId).join(",") });
    return true;
  }

  /**
   * Diagram: Tab on a shape. A child of the same shape is created on the
   * page, joined to its parent by a draw.io arrow (a real, editable arrow
   * flagged `tree`), and the parent's whole tree is laid out again beside it:
   * one column per level, centred on its parent, 60 px between levels and
   * 30 px between siblings. Tab children have no place of their own: the
   * layout always decides it, as for mind-map topics. One history entry for all of it.
   * `afterId`: a child of `parentId` the new one goes right after (Enter);
   * without it, the new one is the last.
   */
  diagramTab(parentId: string, afterId?: string): string | null {
    const page = this.diagramPageId();
    const parent = this.model.node(parentId);
    if (!page || !parent || parent.parentId !== page) return null;
    const pageNode = this.model.requireNode(page);
    const id = uid("n");
    const style = this.diagramTabChildStyle(this.diagramTreeDepth(parentId) + 1);
    const resolve = imageResolver(this.sheet);
    const sizeOf = (nid: string): { w: number; h: number } => {
      if (nid === id) {
        const probe = { ...parent, id, title: "", titleRuns: [{ text: "" }], style, childrenIds: [] } as MindNode;
        return measureNode(probe, this.measurer, resolve);
      }
      return measureNode(this.model.requireNode(nid), this.measurer, resolve);
    };
    // The tree: Tab arrows from each shape, in creation order, plus the new one.
    const idx = this.getDiagramTreeIndex();
    const kidsOf = (nid: string): string[] => {
      const kids = idx?.children.get(nid) ?? [];
      if (nid !== parentId) return kids;
      const i = afterId ? kids.lastIndexOf(afterId) + 1 : 0;
      return i > 0 ? [...kids.slice(0, i), id, ...kids.slice(i)] : [...kids, id];
    };
    const after = afterId ? this.sheet.relationships.findIndex((r) => r.tree && r.fromId === parentId && r.toId === afterId) : -1;
    // From the top of the tree, not from the parent: the parent's column may
    // have grown past its own slot, and its siblings' branches must make room.
    const posOf = this.diagramTreePositions(this.diagramTreeTop(parentId), { id, size: sizeOf(id), kids: kidsOf });

    const ops: Op[] = [];
    const pAt = parent.style.freeformPosition ?? { x: FREEFORM_PADDING, y: FREEFORM_HEADER + FREEFORM_PADDING };
    const newAt = posOf.get(id) ?? { x: pAt.x + sizeOf(parentId).w + DIAGRAM_LEVEL, y: pAt.y };
    ops.push(makeOp<Op & { type: "createNode" }>("createNode", {
      id, nodeType: "subtopic", parentId: page, index: pageNode.childrenIds.length,
      title: "", titleRuns: [{ text: "" }],
      style: { ...style, freeformPosition: newAt },
      position: { x: pageNode.position.x + newAt.x, y: pageNode.position.y + newAt.y, manual: false },
    }));
    ops.push(makeOp<Op & { type: "createRelationship" }>("createRelationship", {
      relationship: {
        id: uid("rel"), fromId: parentId, toId: id, tree: true,
        connector: "elbow", lineStyle: "solid", endArrow: "triangle",
        fromAnchor: { x: 1, y: 0.5 }, toAnchor: { x: 0, y: 0.5 },
      },
      ...(after >= 0 ? { index: after + 1 } : {}),
    }));
    for (const [nid, at] of posOf) {
      if (nid === id) continue;
      const n = this.model.requireNode(nid);
      const cur = n.style.freeformPosition;
      if (cur && cur.x === at.x && cur.y === at.y) continue;
      ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id: nid, style: { ...n.style, freeformPosition: at }, prev: n.style }));
    }
    this.execOps(ops);
    this.settleLayoutNow();
    trace.applied("diagram:tab", { parent: parentId, child: id, moved: posOf.size - 1 });
    return id;
  }

  createChild(): void {
    const node = this.selectionNode ?? this.model.rootNode;
    // Diagram: Tab on a shape of the page grows the diagram's tree; the
    // selection stays on the parent, so repeated Tab adds siblings.
    const page = this.diagramPageId();
    // Nothing selected on a diagram: there is no shape to grow from (it used
    // to drop a mind-map "Main Topic" on the page).
    if (page && node.id === page) return this.toast("Select a shape to add a child to it");
    if (page && node.parentId === page) {
      this.diagramTab(node.id);
      return;
    }
    if (this.inDiagramContainer(node)) {
      this.diagramContainerChild(node);
      return;
    }
    const type: NodeType = node.type === "central" ? "main" : "subtopic";
    const id = uid("n");
    const position = this.createNodePosition(node);
    this.execOps([makeOp<Op & { type: "createNode" }>("createNode", {
      id, nodeType: type, parentId: node.id, index: node.childrenIds.length, title: this.defaultTopicTitle(),
      position,
    })]);
    // Tab spawns the child without entering edit mode: the selection stays on
    // the source node, so repeated Tab keeps adding siblings under the same
    // parent instead of nesting (or stealing the selection).
    this.settleLayoutNow();
  }

  /**
   * Create a child topic under a SPECIFIC parent and start editing it — the
   * context menu's "New subtopic". Unlike Tab's createChild (which stays on
   * the source node so repeated Tab keeps stacking siblings), a menu action
   * is one-shot: the new topic should be typed into at once, so the overlay
   * opens on it. Returns the new id, or null when the parent is gone.
   */
  createChildOf(parentId: string): string | null {
    const parent = this.model.node(parentId);
    if (!parent) return null;
    // Diagram: "New subtopic" on a shape is Tab's child (same shape, arrow,
    // tree layout), opened for typing.
    const page = this.diagramPageId();
    if (page && parent.parentId === page) {
      const id = this.diagramTab(parentId);
      if (id) this.startEdit(id);
      return id;
    }
    if (this.inDiagramContainer(parent)) {
      const id = this.diagramContainerChild(parent);
      this.startEdit(id);
      return id;
    }
    const type: NodeType = parent.type === "central" ? "main" : "subtopic";
    const id = uid("n");
    const position = this.createNodePosition(parent);
    this.execOps([makeOp<Op & { type: "createNode" }>("createNode", { id, nodeType: type, parentId: parent.id, index: parent.childrenIds.length, title: this.defaultTopicTitle(), position })]);
    this.settleLayoutNow();
    this.startEdit(id);
    return id;
  }

  /** Create a diagram canvas as a child of the selected topic. */
  createFreeformTopic(parentId?: string): void {
    const parent = parentId ? this.model.node(parentId) : this.selectionNode ?? this.model.rootNode;
    if (!parent) return;
    const id = uid("n");
    this.execOps([makeOp<Op & { type: "createNode" }>("createNode", {
      id, nodeType: parent.type === "central" ? "main" : "subtopic",
      parentId: parent.id, index: parent.childrenIds.length,
      title: "Freeform", titleRuns: [{ text: "Freeform" }],
      // No fill: a freeform board is a surface, and its surface is the theme's
      // background (white on light, near-black on dark, paper on vanilla). An
      // explicit white here would stay white when the theme changes.
      style: { freeform: true, width: 720, height: 480, shape: "rounded", stroke: "#94a3b8", borderWidth: 1 },
      position: this.createNodePosition(parent),
    })]);
    this.settleLayoutNow();
    this.select(id);
  }

  /**
   * A diagram container (swimlane) inside a canvas, centred on the point: a
   * nested canvas drawn as a box with a title band. Items dropped or pasted
   * into it live in it and move with it.
   */
  createFreeformContainer(parentId: string, x: number, y: number): string | null {
    const parent = this.model.node(parentId);
    if (!parent?.style.freeform) return null;
    if (isDiagramPage(this.sheet, parentId) && this.offDiagramPaper(x, y, "container")) return null;
    const id = uid("n"), w = 260, h = 170;
    const px = Math.max(FREEFORM_PADDING, Math.round(x - w / 2 - parent.position.x));
    const py = Math.max(FREEFORM_HEADER + FREEFORM_PADDING, Math.round(y - h / 2 - parent.position.y));
    this.execOps([makeOp<Op & { type: "createNode" }>("createNode", {
      id, nodeType: "subtopic", parentId, index: parent.childrenIds.length,
      title: "Container", titleRuns: [{ text: "Container" }],
      style: { freeform: true, container: { headerFill: "transparent" }, freeformPosition: { x: px, y: py }, width: w, height: h, shape: "rect", fill: "transparent", borderWidth: 1, fontSize: 13 },
      position: { x: parent.position.x + px, y: parent.position.y + py, manual: false },
    })]);
    this.settleLayoutNow();
    this.select(id);
    return id;
  }

  /**
   * Real document nodes share editing, links, copy, undo and persistence.
   *
   * `shape` (the double-click picker, draw.io style) makes a box of a fixed
   * starting size CENTRED on the point, outlined in its branch colour with no
   * fill, so it reads on the grid in every theme; without it the item is plain
   * left-aligned text with its top-left at the point, as before.
   */
  createFreeformItem(parentId: string, x?: number, y?: number, text = "", imageId?: string, shape?: FreeformShape): string | null {
    const parent = this.model.node(parentId);
    if (!parent?.style.freeform) return null;
    const id = uid("n"), offset = parent.childrenIds.length * 24;
    // The diagram page has no header and grows any direction: no dead band
    // at its top or left, and an item with no place goes to the view's
    // middle (16 + 24 px per existing item put it far off-screen).
    const onPage = isDiagramPage(this.sheet, parentId);
    if (onPage && x === undefined && y === undefined) {
      // Under the pointer when it is over the paper (a paste), else the
      // view's middle moved onto the paper.
      ({ x, y } = this.pointerIn(parentId) ?? this.clampToDiagramPaper(this.state.camera.x, this.state.camera.y));
      if (!shape) { x -= 60; y -= 14; }
    } else if (onPage && x !== undefined && y !== undefined && this.offDiagramPaper(x, y)) {
      return null;
    }
    const size = shape ? FREEFORM_SHAPE_SIZES[shape] : null;
    const cx = x === undefined || !size ? x : x - size.w / 2;
    const cy = y === undefined || !size ? y : y - size.h / 2;
    const rawX = (cx ?? parent.position.x + FREEFORM_PADDING + offset) - parent.position.x;
    const rawY = (cy ?? parent.position.y + FREEFORM_HEADER + FREEFORM_PADDING + offset) - parent.position.y;
    const px = onPage ? Math.round(rawX) : Math.max(FREEFORM_PADDING, rawX);
    const py = onPage ? Math.round(rawY) : Math.max(FREEFORM_HEADER + FREEFORM_PADDING, rawY);
    const look: Partial<Style> = imageId
      ? { image: imageId, imageWidth: 180, shape: "none" }
      : size && shape
        ? { shape, width: size.w, height: size.h, borderWidth: 1.5, ...(shape === "actor" ? { titleAt: "bottom" as const } : {}) }
        : { shape: "none", align: "left" };
    // Pasted long text: a reading width from the start, not a tower.
    if (text && !imageId) {
      const probe = { ...DocumentModel.makeNode("subtopic", parentId, text, { ...look }), title: text, titleRuns: [{ text }] } as MindNode;
      const width = this.fittedTextWidth(probe);
      if (width) look.width = width;
    }
    const ops: Op[] = [makeOp<Op & { type: "createNode" }>("createNode", {
      id, nodeType: "subtopic", parentId, index: parent.childrenIds.length,
      title: text, titleRuns: [{ text }],
      style: { freeformPosition: { x: px, y: py }, ...look },
      position: { x: parent.position.x + px, y: parent.position.y + py, manual: false },
    })];
    const att = imageId ? this.sheet.attachments.find((a) => a.id === imageId) : undefined;
    const iw = imageId ? 180 : (size?.w ?? 120);
    const ih = imageId ? (att && att.w > 0 ? Math.round((iw * att.h) / att.w) : 120) : (size?.h ?? 40);
    ops.push(...this.groupAdoptOps([{ id, box: { x: parent.position.x + px, y: parent.position.y + py, w: iw, h: ih } }]));
    this.execOps(ops);
    this.settleLayoutNow();
    if (!text && !imageId) this.startEdit(id); else this.select(id);
    return id;
  }

  /**
   * Import a draw.io diagram into a canvas: every box becomes an item, every
   * connected edge an arrow, in ONE history entry (one Ctrl+Z removes it all)
   * and the canvas grows to hold it (execOps). An empty canvas takes it at its
   * top-left; one with content takes it below what is already there. The new
   * items end up selected, so a drag moves the whole diagram. `pictures`: the
   * embedded pictures, already stored, by the id of the box showing them.
   */
  importDrawio(canvasId: string, diagram: DrawioDiagram, pictures?: Map<string, AttachmentInfo>): { shapes: number; arrows: number } | null {
    const canvas = this.model.node(canvasId);
    if (!canvas?.style.freeform || diagram.vertices.length === 0) return null;
    const resolve = imageResolver(this.sheet);
    let top = FREEFORM_HEADER + FREEFORM_PADDING;
    if (canvas.childrenIds.length || (canvas.style.ink?.length ?? 0) > 0) {
      top = Math.max(top, freeformContentBounds(this.sheet, canvasId, (n) => measureNode(n, this.measurer, resolve)).maxY + 32);
    }
    const minX = Math.min(...diagram.vertices.map((v) => v.x));
    const minY = Math.min(...diagram.vertices.map((v) => v.y));
    const dx = FREEFORM_PADDING - minX, dy = top - minY;
    const byId = new Map(diagram.vertices.map((v) => [v.id, v]));
    // A container's title band is FREEFORM_HEADER tall (a draw.io swimlane's is
    // usually 23-40): what would sit under it moves down, and the container
    // grows by the same amount, so nothing inside is covered or reshuffled.
    const shift = new Map<string, number>();
    for (const v of diagram.vertices) {
      if (!v.container) continue;
      const kids = diagram.vertices.filter((k) => k.parent === v.id);
      const minRel = kids.length ? Math.min(...kids.map((k) => k.y - v.y)) : Infinity;
      shift.set(v.id, Math.max(0, Math.ceil(FREEFORM_HEADER + 6 - minRel)));
    }
    const idMap = new Map<string, string>();
    const world = new Map<string, { x: number; y: number }>();
    const nextIndex = new Map<string, number>([[canvasId, canvas.childrenIds.length]]);
    const ops: Op[] = [];
    const cards = new Map([...(pictures?.values() ?? [])].map((c) => [c.id, c]));
    for (const a of this.sheet.attachments) cards.delete(a.id);
    if (cards.size) ops.push(makeOp<Op & { type: "setAttachments" }>("setAttachments", { attachments: [...this.sheet.attachments, ...cards.values()], prev: this.sheet.attachments }));
    for (const v of diagram.vertices) {
      const id = uid("n");
      idMap.set(v.id, id);
      const holder = v.parent ? byId.get(v.parent) : undefined;
      const parentId = holder ? idMap.get(holder.id) : canvasId;
      if (!parentId) continue; // a holder that was not created (cannot happen: holders sort first)
      const px = Math.round(holder ? v.x - holder.x : v.x + dx);
      const py = Math.round(holder ? v.y - holder.y + (shift.get(holder.id) ?? 0) : v.y + dy);
      const origin = holder ? world.get(parentId)! : canvas.position;
      world.set(id, { x: origin.x + px, y: origin.y + py });
      const index = nextIndex.get(parentId) ?? 0;
      nextIndex.set(parentId, index + 1);
      const style: Style = {
        freeformPosition: { x: px, y: py },
        shape: v.shape,
        width: Math.round(v.w),
        height: Math.round(v.h + (shift.get(v.id) ?? 0)),
        fontSize: v.fontSize ?? 12,
        align: v.align ?? "center",
      };
      if (v.frame) style.frame = true;
      if (v.rotation) style.rotation = v.rotation;
      if (v.titleAt) style.titleAt = v.titleAt;
      if (v.container) {
        style.freeform = true;
        style.container = v.headerFill ? { headerFill: v.headerFill } : {};
        style.fontSize = v.fontSize ?? 13;
      }
      if (!v.text) style.borderWidth = v.strokeWidth ?? 1;
      if (v.fill) style.fill = v.fill;
      if (v.stroke) style.stroke = v.stroke;
      if (v.textColor) style.textColor = v.textColor;
      if (v.dashed) style.borderStyle = "dashed";
      if (v.bold) style.fontWeight = 700;
      if (v.italic) style.italic = true;
      if (v.underline) style.underline = true;
      if (v.opacity !== undefined) style.opacity = v.opacity;
      const card = pictures?.get(v.id);
      if (card && card.w > 0 && card.h > 0) {
        style.image = card.id;
        const k = Math.min(v.w / card.w, v.h / card.h);
        style.imageWidth = Math.max(1, Math.round(card.w * k));
        if (v.shape === "none") {
          // The picture is the item: fitted in its draw.io box, centred there.
          delete style.width;
          delete style.height;
          style.freeformPosition = { x: px + Math.round((v.w - card.w * k) / 2), y: py + Math.round((v.h - card.h * k) / 2) };
        }
      }
      ops.push(makeOp<Op & { type: "createNode" }>("createNode", {
        id, nodeType: "subtopic", parentId, index,
        title: v.label, titleRuns: v.label ? [{ text: v.label }] : [],
        style,
        position: { ...world.get(id)!, manual: false },
      }));
    }
    let arrows = 0;
    for (const e of diagram.edges) {
      const fromId = idMap.get(e.source), toId = idMap.get(e.target);
      if (!fromId || !toId) continue;
      const rel: Relationship = { id: uid("rel"), fromId, toId, connector: e.connector, endArrow: e.endArrow, startArrow: e.startArrow };
      if (e.label) rel.label = e.label;
      if (e.color && e.color !== "transparent") rel.color = e.color;
      if (e.width) rel.width = e.width;
      if (e.lineStyle) rel.lineStyle = e.lineStyle;
      if (e.fromAnchor) rel.fromAnchor = e.fromAnchor;
      if (e.toAnchor) rel.toAnchor = e.toAnchor;
      if (e.points?.length) {
        // Waypoints are measured from the canvas holding the source: this
        // canvas (where the diagram was moved by dx, dy) or an imported
        // container (its own origin, plus the room made under its header).
        const src = byId.get(e.source);
        const holder = src?.parent ? byId.get(src.parent) : undefined;
        const ox = holder ? -holder.x : dx, oy = holder ? -holder.y + (shift.get(holder.id) ?? 0) : dy;
        rel.waypoints = e.points.map((p) => ({ x: Math.round(p.x + ox), y: Math.round(p.y + oy) }));
      }
      ops.push(makeOp<Op & { type: "createRelationship" }>("createRelationship", { relationship: rel }));
      arrows++;
    }
    this.execOps(ops);
    this.settleLayoutNow();
    // The top level only: containers carry what they hold, and a selection
    // spanning two canvases could not be dragged as one.
    this.selectMany(diagram.vertices.filter((v) => !v.parent).map((v) => idMap.get(v.id)!));
    trace.applied("paste:drawio", { canvasId, shapes: idMap.size, arrows, skippedEdges: diagram.skippedEdges });
    return { shapes: idMap.size, arrows };
  }

  /**
   * Paste route for a draw.io diagram: into the selected canvas, or into a new
   * canvas under the selected topic. Returns false when the text is not one.
   */
  private async pasteDrawio(text: string, target: MindNode | null): Promise<boolean> {
    return (await this.drawioInto(text, target)) !== "none";
  }

  /** "none": not a diagram; "failed": a diagram that could not be read; "done": imported. */
  private async drawioInto(text: string, target: MindNode | null): Promise<"none" | "failed" | "done"> {
    if (!looksLikeDrawio(text)) return "none";
    const sheet = this.sheet;
    const diagram = await parseDrawio(text);
    if (this.sheet !== sheet) return "failed";
    if (!diagram || diagram.vertices.length === 0) {
      this.toast("This draw.io diagram could not be read");
      trace.ignored("paste:drawio", "unreadable or empty diagram");
      return "failed";
    }
    // The embedded pictures first: the same one on many boxes is stored once.
    const pictures = new Map<string, AttachmentInfo>();
    let lostPictures = diagram.vertices.filter((v) => v.linkedPicture).length;
    const uses = new Map<string, string[]>();
    for (const v of diagram.vertices) if (v.picture) uses.set(v.picture, [...(uses.get(v.picture) ?? []), v.id]);
    await Promise.all([...uses].map(async ([uri, ids]) => {
      const blob = pictureBlob(uri);
      const res = blob ? await this.importToCard(blob) : null;
      if (res?.ok) for (const id of ids) pictures.set(id, res.card);
      else lostPictures += ids.length;
    }));
    if (this.sheet !== sheet || (target && !this.model.node(target.id))) return "failed";
    let canvasId = target?.style.freeform ? target.id : target ? freeformOwner(this.sheet, target.id) : null;
    if (!canvasId) {
      const parent = target ?? this.model.rootNode;
      this.createFreeformTopic(parent.id);
      canvasId = this.state.selection[0] ?? null;
    }
    const done = canvasId ? this.importDrawio(canvasId, diagram, pictures) : null;
    if (!done) return "failed";
    const skipped = diagram.skippedEdges ? ` (${diagram.skippedEdges} loose arrow${diagram.skippedEdges === 1 ? "" : "s"} skipped)` : "";
    const cut = (diagram.truncated ? " — the diagram was cut off, so its end is missing" : "") + (diagram.pages ? ` (page 1 of ${diagram.pages})` : "");
    this.toast(`Imported ${done.shapes} shape${done.shapes === 1 ? "" : "s"} and ${done.arrows} arrow${done.arrows === 1 ? "" : "s"}${skipped}${lostPictures ? ` — ${lostPictures} picture${lostPictures === 1 ? " is" : "s are"} missing (only embedded pictures are imported)` : ""}${cut}`);
    return "done";
  }

  async addFreeformImageFile(parentId: string, file: Blob & { name?: string }, x: number, y: number): Promise<void> {
    const sheet = this.sheet;
    const res = await this.importToCard(file);
    if (!res.ok) { this.toast(res.reason); return; }
    if (this.sheet !== sheet || !sheet.nodes[parentId]?.style.freeform) return;
    if (isDiagramPage(sheet, parentId) && this.offDiagramPaper(x, y, "image")) return;
    if (!sheet.attachments.some((a) => a.id === res.card.id)) sheet.attachments.push({ ...res.card });
    this.createFreeformItem(parentId, x, y, "", res.card.id);
  }

  /**
   * Many pictures into a canvas at once: imported in parallel, laid out as a
   * grid from the point (rows as tall as their tallest picture), one history
   * entry, all selected so a drag moves the lot.
   */
  async addFreeformImageFiles(parentId: string, files: (Blob & { name?: string })[], x: number, y: number): Promise<void> {
    if (files.length === 1) return this.addFreeformImageFile(parentId, files[0], x, y);
    const sheet = this.sheet;
    if (files.length === 0 || (isDiagramPage(sheet, parentId) && this.offDiagramPaper(x, y, "image"))) return;
    const { cards, failed, reason, cancelled } = await this.importFilesBatch(files);
    if (this.sheet !== sheet) return void this.toast("The document changed before the pictures arrived");
    const parent = this.model.node(parentId);
    if (!parent?.style.freeform) return;
    if (cards.length > 0) {
      const have = new Set(sheet.attachments.map((a) => a.id));
      const W = 180, GAP = 24, cols = Math.ceil(Math.sqrt(cards.length));
      const onPage = isDiagramPage(sheet, parentId);
      const left = Math.round(x - parent.position.x), top = Math.round(y - parent.position.y);
      const x0 = onPage ? left : Math.max(FREEFORM_PADDING, left);
      let rowY = onPage ? top : Math.max(FREEFORM_HEADER + FREEFORM_PADDING, top);
      const ops: Op[] = [];
      const items: { id: string; box: Box }[] = [];
      for (let i = 0; i < cards.length; i += cols) {
        const row = cards.slice(i, i + cols);
        const heights = row.map((c) => (c.w > 0 ? Math.round((W * c.h) / c.w) : 120));
        row.forEach((card, c) => {
          if (!have.has(card.id)) { have.add(card.id); sheet.attachments.push({ ...card }); }
          const id = uid("n"), at = { x: x0 + c * (W + GAP), y: rowY };
          const world = { x: parent.position.x + at.x, y: parent.position.y + at.y };
          ops.push(makeOp<Op & { type: "createNode" }>("createNode", {
            id, nodeType: "subtopic", parentId, index: parent.childrenIds.length + i + c,
            title: "", titleRuns: [{ text: "" }],
            style: { freeformPosition: at, image: card.id, imageWidth: W, shape: "none" },
            position: { ...world, manual: false },
          }));
          items.push({ id, box: { ...world, w: W, h: heights[c] } });
        });
        rowY += Math.max(...heights) + GAP;
      }
      ops.push(...this.groupAdoptOps(items));
      this.execOps(ops);
      this.settleLayoutNow();
      this.selectMany(items.map((it) => it.id));
      trace.applied("image:batch", { parentId, added: cards.length, failed });
    }
    const added = `${cards.length} picture${cards.length === 1 ? "" : "s"} added`;
    if (cancelled) this.toast(cards.length ? `Import cancelled — ${added}` : "Import cancelled");
    else if (failed) this.toast(`${added}, ${failed} refused${reason ? ` — ${reason}` : ""}`);
    else this.toast(added);
  }

  /** Several pictures pasted at once: a gallery takes them as cells, a canvas as a grid. */
  async pasteImageFiles(files: (Blob & { name?: string })[]): Promise<void> {
    const node = files.length > 1 ? this.imagePasteTarget() : undefined;
    const canvas = node && !node.style.gallery ? (node.style.freeform ? node.id : freeformOwner(this.sheet, node.id)) : null;
    if (node?.style.gallery) {
      const res = await this.addGalleryImageFiles(node.id, files);
      if (res.failed > 0) this.toast(`${res.added} added, ${res.failed} refused${res.reason ? ` — ${res.reason}` : ""}`);
    } else if (canvas) {
      const at = this.pointerIn(canvas) ?? (isDiagramPage(this.sheet, canvas)
        ? this.clampToDiagramPaper(this.state.camera.x, this.state.camera.y)
        : { x: node!.position.x + 24, y: node!.position.y + 24 });
      await this.addFreeformImageFiles(canvas, files, at.x, at.y);
    } else if (files.length > 0) {
      const ok = await this.pasteImageFile(files[0]);
      if (ok && files.length > 1) this.toast(`Pasted the first of ${files.length} pictures — a topic takes one at a time`);
    }
  }

  /** Capture a subtree into a canvas in one reversible history entry. */
  moveIntoFreeform(id: string, parentId: string, x: number, y: number): void {
    const node = this.model.node(id), parent = this.model.node(parentId);
    if (!node || !parent?.style.freeform || node.type === "central" || id === parentId || this.isDescendant(id, parentId)) return;
    // No clamp: dropped past any edge, the canvas grows on that side (execOps).
    const px = x - parent.position.x;
    const py = y - parent.position.y;
    const internal = freeformOwner(this.sheet, id) === parentId;
    const actualParent = internal && node.parentId ? this.model.requireNode(node.parentId) : parent;
    const offset = { x: parent.position.x + px - actualParent.position.x, y: parent.position.y + py - actualParent.position.y };
    const ops: Op[] = [];
    // Diagram: a Tab shape dropped into a container leaves the page's tree.
    // Its Tab arrows go (the arrow from its parent, and those to its own
    // children, which stay on the page as trees of their own) — kept, they
    // dangled into the container and the parent's column kept a gap. Deleting
    // them relays the trees they leave (execOps: lostChildOf).
    const tree = this.getDiagramTreeIndex();
    if (!internal && tree && node.parentId === tree.pageId && parentId !== tree.pageId) {
      for (const r of this.sheet.relationships) {
        if (r.tree && (r.fromId === id || r.toId === id)) ops.push(makeOp<Op & { type: "deleteRelationship" }>("deleteRelationship", { id: r.id, relationship: r }));
      }
    }
    if (!internal && node.parentId !== parentId) ops.push(makeOp<Op & { type: "moveNode" }>("moveNode", {
      id, fromParentId: node.parentId, fromIndex: node.parentId ? this.model.requireNode(node.parentId).childrenIds.indexOf(id) : 0,
      toParentId: parentId, toIndex: parent.childrenIds.length,
    }));
    // Diagram: a Tab child dragged within the page moves like a mind-map
    // topic — it takes a new place in its parent's column (by where it was
    // dropped) and the layout puts it there; it is never left where dropped.
    if (internal && isDiagramPage(this.sheet, parentId) && this.getDiagramTreeIndex()?.parent.has(id)) {
      const reorder = this.diagramReorderOps(id, y + measureNode(node, this.measurer, imageResolver(this.sheet)).h / 2);
      if (reorder.length) this.execOps(reorder);
      this.settleLayoutNow();
      this.select(id);
      return;
    }
    const capture = (n: MindNode, offset: { x: number; y: number }): void => {
      ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id: n.id, style: { ...n.style, freeformPosition: offset }, prev: n.style }));
      if (internal || n.style.freeform) return;
      n.childrenIds.forEach((childId, index) => {
        const child = this.model.requireNode(childId);
        const local = freeformOwner(this.sheet, n.id) ? freeformOffset(child, index) : { x: child.position.x - n.position.x, y: child.position.y - n.position.y };
        capture(child, local);
      });
    };
    capture(node, offset);
    const resolve = imageResolver(this.sheet);
    const sz = measureNode(node, this.measurer, resolve);
    const moved: { id: string; box: Box }[] = [{ id, box: { x, y, w: sz.w, h: sz.h } }];
    // Diagram: the shapes Tab grew from it move with it, by the same amount.
    const from = node.style.freeformPosition;
    if (internal && from && isDiagramPage(this.sheet, parentId)) {
      const dx = offset.x - from.x, dy = offset.y - from.y;
      for (const fid of this.diagramFollowers(id)) {
        const f = this.model.requireNode(fid), at = f.style.freeformPosition;
        if (!at || (dx === 0 && dy === 0)) continue;
        ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id: fid, style: { ...f.style, freeformPosition: { x: at.x + dx, y: at.y + dy } }, prev: f.style }));
        const fsz = measureNode(f, this.measurer, resolve);
        moved.push({ id: fid, box: { x: parent.position.x + at.x + dx, y: parent.position.y + at.y + dy, w: fsz.w, h: fsz.h } });
      }
    }
    ops.push(...this.groupAdoptOps(moved));
    this.execOps(ops);
    this.settleLayoutNow();
    this.select(id);
  }

  /**
   * Create an EMPTY code topic under the selection (or a given parent) — the
   * context menu's "New code topic" (T22). The block must appear even with no
   * source: the user spawns it, then pastes code into it. The language starts
   * as "text" and is re-sniffed on the first paste (setCodeSource).
   */
  createCodeTopic(parentId?: string): void {
    const parent = parentId ? this.model.node(parentId) : this.selectionNode ?? this.model.rootNode;
    if (!parent) return;
    const type: NodeType = parent.type === "central" ? "main" : "subtopic";
    const id = uid("n");
    const position = this.createNodePosition(parent);
    this.execOps([makeOp<Op & { type: "createNode" }>("createNode", {
      id,
      nodeType: type,
      parentId: parent.id,
      index: parent.childrenIds.length,
      title: "",
      titleRuns: [],
      style: { code: { lang: "text" } },
      position,
    })]);
    this.settleLayoutNow();
    this.select(id);
    trace.applied("code:create-empty", { nodeId: id, parentId: parent.id });
  }

  /**
   * Create an EMPTY gallery topic under the selection (or a given parent) —
   * the context menu's "New gallery topic" (T25). The node is born with
   * `gallery: { items: [] }`, not without the field, because the user
   * DECLARED it a gallery: the Inspector shows its "Add images…" state and a
   * file dropped on it routes into the grid instead of an edge slot.
   *
   * That is a deliberate exception to putGallery's empty-drop rule. The rule
   * governs EDITS — a grid that empties collapses back to a plain topic, so
   * "no gallery" and "a gallery of nothing" never linger as two states
   * galleryExtent has to tell apart. Creation is the one moment the intent is
   * explicit and the state is transient (it lasts until the first image, or
   * until the user deletes the topic).
   */
  createGalleryTopic(parentId?: string, opts: { masonry?: boolean } = {}): void {
    const parent = parentId ? this.model.node(parentId) : this.selectionNode ?? this.model.rootNode;
    if (!parent) return;
    const type: NodeType = parent.type === "central" ? "main" : "subtopic";
    const id = uid("n");
    const position = this.createNodePosition(parent);
    this.execOps([makeOp<Op & { type: "createNode" }>("createNode", {
      id,
      nodeType: type,
      parentId: parent.id,
      index: parent.childrenIds.length,
      title: "",
      titleRuns: [],
      // No frame of its own for the seamless one: a branch colour would show
      // under its shorter columns.
      style: opts.masonry ? { gallery: { items: [], masonry: true }, fill: "transparent", borderStyle: "none" } : { gallery: { items: [] } },
      position,
    })]);
    this.settleLayoutNow();
    this.select(id);
    trace.applied("gallery:create-empty", { nodeId: id, parentId: parent.id });
  }

  /**
   * Replace the SOURCE of a code topic with pasted text (T22). The language
   * is re-sniffed from the new source: a block spawned empty by the context
   * menu gains its grammar on the first paste, and pasting different code
   * updates it. Both ops go out in ONE batch, so a single Ctrl+Z undoes the
   * whole paste.
   */
  setCodeSource(id: string, text: string): void {
    const node = this.model.node(id);
    if (!node) return;
    const lang = guessCodeLang(text);
    const ops: Op[] = [makeOp<Op & { type: "setTitle" }>("setTitle", {
      id,
      title: text,
      prev: node.title,
      titleRuns: [{ text }],
      prevRuns: node.titleRuns,
    })];
    if (node.style.code?.lang !== lang) {
      ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", {
        id,
        style: { ...node.style, code: { lang } },
        prev: node.style,
      }));
    }
    this.execOps(ops);
    this.settleLayoutNow();
    this.select(id);
    trace.applied("paste:code:into", { nodeId: id, lang, chars: text.length });
  }

  /** Build a code topic under the current selection from the clipboard text
   *  (T22). The SOURCE is stored verbatim, newlines and leading spaces
   *  included; the colours are derived at paint time from the theme and are
   *  never written to the document — a snippet pasted from a dark editor must
   *  not carry that editor's palette into a light map, forever. */
  async pasteCodeFromClipboard(): Promise<void> {
    const parent = this.selectionNode ?? this.model.rootNode;
    if (!parent) return;
    const text = await navigator.clipboard.readText().catch(() => null);
    if (!text) return trace.ignored("paste:code", "clipboard empty or blocked");
    const lang = guessCodeLang(text);
    const id = uid("n");
    const type: NodeType = parent.type === "central" ? "main" : "subtopic";
    const position = this.createNodePosition(parent);
    this.execOps([
      makeOp<Op & { type: "createNode" }>("createNode", {
        id,
        nodeType: type,
        parentId: parent.id,
        index: parent.childrenIds.length,
        title: text,
        // One plain run: a code topic carries no inline styling, and I5 needs
        // runsToPlain(titleRuns) === title for every consumer (search, export,
        // outliner) to keep working.
        titleRuns: [{ text }],
        style: { code: { lang } },
        position,
      }),
    ]);
    this.settleLayoutNow();
    this.select(id);
    trace.applied("paste:code", { nodeId: id, lang, chars: text.length, lines: text.split("\n").length });
  }

  createParent(): void {
    const node = this.selectionNode;
    if (!node || !node.parentId) return;
    const parent = this.model.requireNode(node.parentId);
    const type: NodeType = parent.type === "central" ? "main" : "subtopic";
    const newId = uid("n");
    const idx = parent.childrenIds.indexOf(node.id);
    const ops: Op[] = [
      makeOp<Op & { type: "createNode" }>("createNode", { id: newId, nodeType: type, parentId: parent.id, index: idx, title: this.defaultTopicTitle() }),
      makeOp<Op & { type: "moveNode" }>("moveNode", {
        id: node.id,
        fromParentId: parent.id,
        fromIndex: idx + 1,
        toParentId: newId,
        toIndex: 0,
      }),
    ];
    if (node.position.manual) {
      ops.push(makeOp<Op & { type: "setPosition" }>("setPosition", {
        id: node.id,
        x: node.position.x,
        y: node.position.y,
        manual: false,
        prev: { ...node.position },
      }));
    }
    this.execOps(ops);
    this.settleLayoutNow();
    this.select(newId);
  }

  createFloatingAt(x: number, y: number): void {
    // A diagram has no floating mind-map topics: everything lives on the
    // paper (a double-click off it used to drop a "New Idea" in the void).
    if (this.diagramPageId()) {
      trace.ignored("dblclick:floating", "diagram: off the paper");
      return;
    }
    const id = uid("n");
    this.execOps([
      makeOp<Op & { type: "createNode" }>("createNode", {
        id,
        nodeType: "floating",
        parentId: null,
        index: 0,
        title: this.defaultTopicTitle(),
        position: { x, y, manual: true },
      }),
    ]);
    this.settleLayoutNow();
    this.startEdit(id);
  }

  promote(): void {
    const node = this.selectionNode;
    if (!node || !node.parentId) return;
    // Diagram: up one level of the Tab tree (onto the grandparent's column);
    // a first-level child is let go as a free shape.
    const idx = this.getDiagramTreeIndex();
    if (idx && node.parentId === idx.pageId) {
      const up = idx.parent.get(node.id);
      if (!up) return this.toast("Already at top level");
      const grand = idx.parent.get(up);
      if (grand) { this.diagramReparent(node.id, grand); return; }
      const arrows = this.sheet.relationships.filter((r) => r.tree && r.toId === node.id);
      this.execOps(arrows.map((r) => makeOp<Op & { type: "deleteRelationship" }>("deleteRelationship", { id: r.id, relationship: r })));
      this.settleLayoutNow();
      return;
    }
    const parent = this.model.requireNode(node.parentId);
    if (!parent.parentId) {
      this.toast("Already at top level");
      return;
    }
    const grand = this.model.requireNode(parent.parentId);
    const fromIndex = parent.childrenIds.indexOf(node.id);
    const toIndex = grand.childrenIds.indexOf(parent.id) + 1;
    const ops: Op[] = [makeOp<Op & { type: "moveNode" }>("moveNode", { id: node.id, fromParentId: parent.id, fromIndex, toParentId: grand.id, toIndex })];
    if (node.position.manual) {
      ops.push(makeOp<Op & { type: "setPosition" }>("setPosition", {
        id: node.id,
        x: node.position.x,
        y: node.position.y,
        manual: false,
        prev: { ...node.position },
      }));
    }
    this.execOps(ops);
  }

  demote(): void {
    const node = this.selectionNode;
    if (!node || !node.parentId) return;
    // Diagram: becomes the Tab child of the sibling above it in its column.
    const tree = this.getDiagramTreeIndex();
    if (tree && node.parentId === tree.pageId) {
      const up = tree.parent.get(node.id);
      const col = up ? tree.children.get(up) ?? [] : [];
      const at = col.indexOf(node.id);
      if (at > 0) this.diagramReparent(node.id, col[at - 1]);
      return;
    }
    const parent = this.model.requireNode(node.parentId);
    const idx = parent.childrenIds.indexOf(node.id);
    if (idx <= 0) return;
    const prev = this.model.requireNode(parent.childrenIds[idx - 1]);
    const ops: Op[] = [makeOp<Op & { type: "moveNode" }>("moveNode", { id: node.id, fromParentId: parent.id, fromIndex: idx, toParentId: prev.id, toIndex: prev.childrenIds.length })];
    if (node.position.manual) {
      ops.push(makeOp<Op & { type: "setPosition" }>("setPosition", {
        id: node.id,
        x: node.position.x,
        y: node.position.y,
        manual: false,
        prev: { ...node.position },
      }));
    }
    this.execOps(ops);
  }

  /** Optional hook fired right before toggleCollapsed mutates the sheet (V9 tween). */
  onBeforeCollapse: ((id: string) => void) | null = null;

  toggleCollapsed(id: string): void {
    const node = this.model.node(id);
    if (!node) return;
    if (this.onBeforeCollapse) {
      let vis = 0;
      const q = [...node.childrenIds];
      while (q.length > 0 && vis < 300) {
        const cid = q.pop()!;
        const c = this.model.node(cid);
        if (!c) continue;
        vis++;
        if (!c.collapsed) q.push(...c.childrenIds);
      }
      if (vis < 300) this.onBeforeCollapse(id);
    }
    this.execOps([makeOp<Op & { type: "setCollapsed" }>("setCollapsed", { id, collapsed: !node.collapsed, prev: node.collapsed })]);
  }

  expandAll(id: string): void {
    const ops: Op[] = [];
    for (const sid of this.model.subtreeIds(id)) {
      const n = this.model.node(sid);
      if (n?.collapsed) ops.push(makeOp<Op & { type: "setCollapsed" }>("setCollapsed", { id: sid, collapsed: false, prev: true }));
    }
    if (ops.length) this.execOps(ops);
  }

  deleteSelection(): void {
    this.deleteNodes([...this.state.selection]);
  }

  /** Delete nodes (and descendants); central topic is protected. */
  deleteNodes(ids: string[]): void {
    const ops = this.deleteNodeOps(ids);
    if (ops.length) {
      this.execOps(ops);
      this.closeOrphanStudyWindows();
      this.setSelectionTarget({ kind: "none" });
      this.notify();
    }
  }

  /**
   * The ops deleting `ids` with everything that goes with them (subtrees,
   * arrows, emptied groups and summaries, chart notes). `withFollowers`:
   * a diagram shape also takes the Tab tree grown from it.
   */
  private deleteNodeOps(ids: string[], withFollowers = true): Op[] {
    const picked = [...new Set(ids)].filter((id) => id !== this.sheet.rootNodeId && this.model.node(id));
    // Diagram: a shape takes the tree Tab grew from it along, as a topic takes
    // its branch on a map. (A child kept is dragged onto another shape first.)
    const asked = [...new Set(picked.flatMap((id) => [id, ...(withFollowers ? this.diagramFollowers(id) : [])]))];
    // A chart takes its slot notes with it: they are floating topics, outside
    // its subtree, and would otherwise linger as notes of nothing.
    const notes = asked.flatMap((id) => this.model.subtreeIds(id).flatMap((sid) => chartNoteIds(this.sheet, sid)));
    const pruned = [...new Set([...asked, ...notes])];
    // Drop every id that has an ANCESTOR in the set, whatever order the
    // selection lists them in. Checking only the ids kept so far let a child
    // listed before its ancestor through: two ops, and the undo restored the
    // child into a parent that the ancestor's restore had already brought back
    // with it — the same id twice in childrenIds.
    const toDelete = this.topmostIds(pruned);
    const ops: Op[] = [];
    // Each op's index must be the child's position at the moment THAT op
    // runs, i.e. after the earlier deletes of the batch. Undo replays the
    // inverses last-first, so with batch-start indices siblings [A,B,C] came
    // back as [A,C,B]. Simulate the parents' lists as the batch shrinks them.
    const liveKids = new Map<string, string[]>();
    // A relationship joining two deleted subtrees is carried by ONE op only:
    // otherwise both restores push it and undo duplicates it.
    const claimedRels = new Set<string>();
    for (const id of toDelete) {
      const node = this.model.node(id)!;
      const subtree = this.model.subtreeIds(id).map((sid) => this.model.node(sid)!).filter(Boolean);
      const subtreeSet = new Set(subtree.map((s) => s.id));
      const removedRelationships = this.sheet.relationships.filter(
        (r) => !claimedRels.has(r.id) && (subtreeSet.has(r.fromId) || subtreeSet.has(r.toId))
      );
      for (const r of removedRelationships) claimedRels.add(r.id);
      const parentId = node.parentId;
      let index = 0;
      if (parentId) {
        let kids = liveKids.get(parentId);
        if (!kids) liveKids.set(parentId, (kids = [...this.model.requireNode(parentId).childrenIds]));
        index = kids.indexOf(id);
        if (index >= 0) kids.splice(index, 1);
        else index = 0;
      }
      ops.push(makeOp<Op & { type: "deleteNode" }>("deleteNode", { id, parentId, index, subtree, removedRelationships }));
    }
    // Drop groups/summaries whose members are all gone (their boxes/braces
    // would dangle otherwise). Undo of the batch restores them.
    const deletedSet = new Set<string>();
    for (const id of toDelete) for (const sid of this.model.subtreeIds(id)) deletedSet.add(sid);
    // A member already missing counts as gone too (groups left behind by
    // earlier one-by-one deletes, before members were pruned).
    const gone = (m: string): boolean => deletedSet.has(m) || !this.sheet.nodes[m];
    for (const g of this.sheet.boundaries) {
      // Some members deleted: drop them from the group, or deleting the rest
      // one by one never empties it and it lingers as a zombie box.
      if (g.memberIds.some(gone) && !g.memberIds.every(gone)) {
        ops.push(makeOp<Op & { type: "setGroup" }>("setGroup", { id: g.id, group: { ...g, memberIds: g.memberIds.filter((m) => !gone(m)) }, prev: g }));
        continue;
      }
      if (g.memberIds.length > 0 && g.memberIds.every(gone)) {
        for (const r of this.sheet.relationships) {
          if (!claimedRels.has(r.id) && (r.fromId === g.id || r.toId === g.id)) {
            claimedRels.add(r.id);
            ops.push(makeOp<Op & { type: "deleteRelationship" }>("deleteRelationship", { id: r.id, relationship: r }));
          }
        }
        ops.push(makeOp<Op & { type: "deleteGroup" }>("deleteGroup", { id: g.id, group: g }));
      }
    }
    for (const s of this.sheet.summaries) {
      if (s.memberIds.some(gone) && !s.memberIds.every(gone)) {
        ops.push(makeOp<Op & { type: "setSummary" }>("setSummary", { id: s.id, summary: { ...s, memberIds: s.memberIds.filter((m) => !gone(m)) }, prev: s }));
        continue;
      }
      if (s.memberIds.length > 0 && s.memberIds.every(gone)) {
        ops.push(makeOp<Op & { type: "deleteSummary" }>("deleteSummary", { id: s.id, summary: s }));
      }
    }
    // A note deleted on its own leaves its slot: clear the slot's `noteId` in
    // the same batch, so one Ctrl+Z brings the note back AND re-attaches it.
    const chartsToClear = new Set<string>();
    for (const id of deletedSet) {
      const chartId = this.model.node(id)?.style.chartNote?.chartId;
      if (chartId && !deletedSet.has(chartId) && this.model.node(chartId)?.style.gallery?.chart) chartsToClear.add(chartId);
    }
    for (const chartId of chartsToClear) {
      const chart = this.model.requireNode(chartId);
      const g = chart.style.gallery!;
      const items = g.items.map((it) => {
        if (!it.noteId || !deletedSet.has(it.noteId)) return { ...it };
        const { noteId: _drop, ...rest } = it;
        return rest;
      });
      ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id: chartId, style: { ...chart.style, gallery: { ...g, items } }, prev: chart.style }));
    }
    return ops;
  }

  /**
   * A quiz or flashcard window whose owner is gone — a deleted topic, or a
   * group deleted because all its topics were — closes, as deleteGroup does.
   * Left open it pointed at nothing, and an undo brought it back on screen.
   */
  private closeOrphanStudyWindows(): void {
    const gone = (o: { nodeId: string } | { groupId: string }): boolean =>
      "groupId" in o ? !this.sheet.boundaries.some((g) => g.id === o.groupId) : !this.model.node(o.nodeId);
    if (this.state.quizOpen && gone(this.state.quizOpen)) this.closeQuiz();
    if (this.state.flashcardsOpen && gone(this.state.flashcardsOpen)) this.closeFlashcards();
  }

  private isDescendant(ancestorId: string, id: string): boolean {
    let cur = this.model.node(id)?.parentId ?? null;
    while (cur) {
      if (cur === ancestorId) return true;
      cur = this.model.node(cur)?.parentId ?? null;
    }
    return false;
  }

  /**
   * The ids of `ids` that have no ancestor in `ids`, in their original order.
   * One walk up per id against a set: the pairwise isDescendant it replaces
   * was quadratic in the selection (and times the depth).
   */
  private topmostIds(ids: string[]): string[] {
    const set = new Set(ids);
    return ids.filter((id) => {
      const seen = new Set<string>();
      let cur = this.model.node(id)?.parentId ?? null;
      while (cur && !seen.has(cur)) {
        if (set.has(cur)) return false;
        seen.add(cur);
        cur = this.model.node(cur)?.parentId ?? null;
      }
      return true;
    });
  }

  /** Descendant ids whose position is manually pinned (must follow their parent). */
  private collectManualDescendants(id: string): string[] {
    const out: string[] = [];
    const stack = [...(this.model.node(id)?.childrenIds ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      const n = this.model.node(cur);
      if (!n) continue;
      if (n.position.manual) out.push(cur);
      stack.push(...n.childrenIds);
    }
    return out;
  }

  sortSiblings(parentId: string, compare: (a: MindNode, b: MindNode) => number): void {
    const parent = this.model.node(parentId);
    if (!parent || parent.childrenIds.length < 2) return;
    const prevOrder = [...parent.childrenIds];
    const order = [...prevOrder].sort((a, b) => compare(this.model.node(a)!, this.model.node(b)!));
    if (order.every((v, i) => v === prevOrder[i])) return;
    this.execOps([makeOp<Op & { type: "sortSiblings" }>("sortSiblings", { parentId, order, prevOrder })]);
  }

  // -------------------------------------------------------------------------
  // Drag & drop
  // -------------------------------------------------------------------------

  setDrop(drop: DropIndicator | null): void {
    this.state.drop = drop;
    this.notify();
  }

  setHover(id: string | null): void {
    if (this.state.hoverId === id) return;
    this.state.hoverId = id;
    this.notifyView();
  }

  /** Reparenting hands the topic back to the automatic layout engine. */
  private releaseManualPosition(node: MindNode): Op | null {
    if (!node.position.manual) return null;
    return makeOp<Op & { type: "setPosition" }>("setPosition", {
      id: node.id,
      x: node.position.x,
      y: node.position.y,
      manual: false,
      prev: { ...node.position },
    });
  }

  /**
   * Hand `node` and every manual descendant back to the layout engine.
   *
   * A drop that names a SLOT — child of X, before/after Y — asks for a position
   * only the layout can compute, so a manual pin left on the node silently wins:
   * `applyLayout` skips manual nodes, so the `moveNode` op reorders
   * `childrenIds` and nothing on screen moves. That is invisible for an ordinary
   * topic, which has no pin, and total for a special one — `insertShape` stamps
   * `manual: true` on every topic it creates, so a shape or code topic could be
   * reordered all day without ever appearing to move.
   *
   * Descendants go too, for the reason the floating branch below already gives:
   * a subtree must re-flow around its root's new position instead of staying
   * pinned to the old one and tearing away from it.
   */
  private releaseManualSubtree(node: MindNode): Op[] {
    const ops: Op[] = [];
    const self = this.releaseManualPosition(node);
    if (self) ops.push(self);
    for (const descId of this.collectManualDescendants(node.id)) {
      const d = this.model.node(descId);
      if (!d) continue;
      ops.push(makeOp<Op & { type: "setPosition" }>("setPosition", {
        id: descId,
        x: d.position.x,
        y: d.position.y,
        manual: false,
        prev: { ...d.position },
      }));
    }
    return ops;
  }

  /** Resolve a drop of `draggedId` over `targetId`/empty space. */
  dropAt(draggedId: string, targetId: string | null, mode: "child" | "before" | "after" | "floating" | "orbit", worldX: number, worldY: number): void {
    const node = this.model.node(draggedId);
    if (!node || draggedId === targetId) {
      this.setDrop(null);
      return;
    }
    if (mode === "orbit") {
      this.dropIntoOrbit(draggedId, worldX, worldY);
      return;
    }
    // A gravitating topic dropped anywhere else takes a slot again: the same
    // undo step clears its orbit.
    const unOrbit = node.style.orbit
      ? makeOp<Op & { type: "setStyle" }>("setStyle", { id: draggedId, style: (({ orbit: _o, ...rest }) => rest)(node.style), prev: node.style })
      : null;
    const exec = (ops: Op[]): void => this.execOps(unOrbit ? [unOrbit, ...ops] : ops);
    if (targetId && this.model.node(targetId)?.style.freeform && mode === "child") {
      this.moveIntoFreeform(draggedId, targetId, worldX, worldY);
      this.setDrop(null);
      return;
    }
    if (targetId) {
      const target = this.model.node(targetId);
      if (!target || this.isDescendant(draggedId, targetId)) {
        this.setDrop(null);
        return;
      }
      if (mode === "child") {
        const ops: Op[] = [makeOp<Op & { type: "moveNode" }>("moveNode", {
          id: draggedId,
          fromParentId: node.parentId,
          fromIndex: node.parentId ? this.model.requireNode(node.parentId).childrenIds.indexOf(draggedId) : 0,
          toParentId: targetId,
          toIndex: target.childrenIds.length,
        })];
        ops.push(...this.releaseManualSubtree(node));
        exec(ops);
      } else if (mode === "before" || mode === "after") {
        if (!target.parentId) {
          this.setDrop(null);
          return;
        }
        const targetParent = this.model.requireNode(target.parentId);
        const targetIdx = targetParent.childrenIds.indexOf(targetId);
        const desired = mode === "after" ? targetIdx + 1 : targetIdx;
        // final index after removing the dragged node (if same parent)
        let finalIdx = desired;
        if (node.parentId === target.parentId) {
          const curIdx = targetParent.childrenIds.indexOf(draggedId);
          if (curIdx >= 0 && curIdx < desired) finalIdx = desired - 1;
        }
        const ops: Op[] = [makeOp<Op & { type: "moveNode" }>("moveNode", {
          id: draggedId,
          fromParentId: node.parentId,
          fromIndex: node.parentId ? this.model.requireNode(node.parentId).childrenIds.indexOf(draggedId) : 0,
          toParentId: target.parentId,
          toIndex: finalIdx,
        })];
        // Only a main topic (root child) or a floating one may hold a free
        // position; anything deeper belongs to the auto layout — the same rule
        // CanvasView applies when it decides a drag may float.
        //
        // So a reparent always releases, and a same-parent reorder releases
        // only when the slot is deeper than a main topic. That was the gap:
        // `insertShape` stamps `manual: true` at every depth, so a shape or
        // code topic sitting among subtopics carried a pin the layout is
        // required to honour. The drop reordered `childrenIds` and the node
        // never moved. A pinned MAIN topic still survives its reorder, which
        // is deliberate and pinned by a test.
        const deeperThanMain = target.parentId !== this.sheet.rootNodeId;
        if (node.parentId !== target.parentId || deeperThanMain) ops.push(...this.releaseManualSubtree(node));
        exec(ops);
      }
    } else if (mode === "floating") {
      // allow floating drops generally; respect sheet setting if manual positioning disabled
      if (!this.sheet.structure.allowManualPositioning) {
        this.setDrop(null);
        return;
      }
      // Only main topics (direct children of root) and floating topics (no
      // parent) may be pinned to an absolute position. Deeper hierarchical
      // nodes stay in the auto layout and follow their parent — dropping one
      // on empty canvas does nothing.
      const isRootChild = node.parentId === this.sheet.rootNodeId;
      const isFloatingTopic = !node.parentId;
      const adoptFloating = (): Op[] => {
        const sz = measureNode(node, this.measurer, imageResolver(this.sheet));
        return this.groupAdoptOps([{ id: draggedId, box: { x: worldX, y: worldY, w: sz.w, h: sz.h } }]);
      };
      if (this.sheet.structure.structureType === "diagram") {
        // draw.io: any shape goes exactly where it is dropped and keeps its
        // parent (and its arrow); its own subtree follows it.
        exec([
          makeOp<Op & { type: "setPosition" }>("setPosition", { id: draggedId, x: worldX, y: worldY, manual: true, prev: node.position }),
          ...adoptFloating(),
        ]);
      } else if (!isRootChild && !isFloatingTopic) {
        this.setDrop(null);
        return;
      }
      // If dragging a direct child of root, allow swapping sides by reordering
      if (this.sheet.structure.structureType === "diagram") {
        /* placed above */
      } else if (isRootChild) {
        const parent = this.model.requireNode(this.sheet.rootNodeId);
        const layout = layoutSheet(this.sheet, false, this.measurer);
        const rootCx = layout.positions.get(this.sheet.rootNodeId)?.x ?? parent.position.x;
        let desiredIndex = worldX < (rootCx + measureNode(parent, this.measurer, imageResolver(this.sheet)).w / 2) ? parent.childrenIds.length : 0;
        // adjust for current index
        const curIdx = parent.childrenIds.indexOf(draggedId);
        if (curIdx >= 0 && curIdx < desiredIndex) desiredIndex = desiredIndex - 1;
        const ops: Op[] = [
          makeOp<Op & { type: "moveNode" }>("moveNode", {
            id: draggedId,
            fromParentId: node.parentId,
            fromIndex: curIdx >= 0 ? curIdx : 0,
            toParentId: parent.id,
            toIndex: desiredIndex,
          }),
          makeOp<Op & { type: "setPosition" }>("setPosition", {
            id: draggedId,
            x: worldX,
            y: worldY,
            manual: true,
            prev: node.position,
          }),
        ];
        // Children must follow the main keeping their relative layout: drop any
        // leftover manual pin on descendants so the whole subtree re-flows
        // around the main's new position.
        for (const descId of this.collectManualDescendants(draggedId)) {
          const d = this.model.node(descId);
          if (!d) continue;
          ops.push(makeOp<Op & { type: "setPosition" }>("setPosition", {
            id: descId,
            x: d.position.x,
            y: d.position.y,
            manual: false,
            prev: { ...d.position },
          }));
        }
        ops.push(...adoptFloating());
        exec(ops);
      } else {
        exec([
          makeOp<Op & { type: "setPosition" }>("setPosition", {
            id: draggedId,
            x: worldX,
            y: worldY,
            manual: true,
            prev: node.position,
          }),
          ...adoptFloating(),
        ]);
      }
    }
    this.setDrop(null);
    this.select(draggedId);
  }

  /** Whether `id` may gravitate on its parent's box (see core/orbit.ts). */
  canOrbit(id: string): boolean {
    return canOrbit(this.sheet, id);
  }

  /** Where a gravitating `id` would sit with its top-left at a world point: an offset from its parent, clamped. */
  private orbitOffset(id: string, worldX: number, worldY: number): { x: number; y: number } | null {
    const node = this.model.node(id);
    const parent = node?.parentId ? this.model.node(node.parentId) : undefined;
    if (!node || !parent) return null;
    const resolve = imageResolver(this.sheet);
    return clampOrbit(
      { x: worldX - parent.position.x, y: worldY - parent.position.y },
      measureNode(parent, this.measurer, resolve),
      measureNode(node, this.measurer, resolve),
    );
  }

  /**
   * Live preview while a child is held over its own parent (or a gravitating
   * one is carried about): it sits where it would land, clamped to the 2/3
   * rule. Transient, like setNodeDragDraft; commitNodeDrag puts it back first.
   */
  setOrbitDraft(id: string, worldX: number, worldY: number): void {
    const node = this.model.node(id);
    const off = this.orbitOffset(id, worldX, worldY);
    if (!node || !off) return;
    node.style = { ...node.style, orbit: off };
    // A pinned topic would keep its pin: applyLayout never moves manual ones.
    if (node.position.manual) node.position = { ...node.position, manual: false };
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  /** The drop half: one undo step sets the orbit and drops any pin the topic had. */
  private dropIntoOrbit(id: string, worldX: number, worldY: number): void {
    const node = this.model.node(id);
    const off = node && canOrbit(this.sheet, id) ? this.orbitOffset(id, worldX, worldY) : null;
    if (!node || !off) {
      this.setDrop(null);
      return;
    }
    const ops: Op[] = [];
    if (node.style.orbit?.x !== off.x || node.style.orbit?.y !== off.y) {
      ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id, style: { ...node.style, orbit: off }, prev: node.style }));
    }
    ops.push(...this.releaseManualSubtree(node));
    this.execOps(ops);
    this.setDrop(null);
    this.select(id);
  }

  /**
   * Main-topic drag (live repositioning): a movable node (root child or
   * floating topic) FOLLOWS the cursor during the drag — ephemeral manual
   * position, no op, no history — and its subtree re-flows around it on
   * every move, so the whole branch slides with the pointer. commitNodeDrag
   * emits ONE setPosition op whose `prev` is the PRE-drag position, so a
   * single undo restores the exact pre-drag state.
   */
  private nodeDragState: { nodeId: string; origPos: Position; origStyle: Style; followers: { id: string; style: Style }[] } | null = null;

  /**
   * Diagram: the shapes Tab grew from `id`, at any depth (following the
   * `tree` arrows), on the same page. They ride along when `id` is moved.
   */
  private diagramFollowers(id: string): string[] {
    const idx = this.getDiagramTreeIndex();
    if (!idx || this.model.node(id)?.parentId !== idx.pageId) return [];
    const out: string[] = [];
    const seen = new Set<string>([id]);
    const queue = [id];
    while (queue.length > 0) {
      const from = queue.shift()!;
      const kids = idx.children.get(from);
      if (!kids) continue;
      for (const toId of kids) {
        if (seen.has(toId)) continue;
        seen.add(toId);
        out.push(toId);
        queue.push(toId);
      }
    }
    return out;
  }

  /**
   * Diagram: page shapes being moved by a command (align, distribute, nudge,
   * Inspector X/Y) as { id → new style }. A moved Tab CHILD is pinned (the
   * next relayout would snap it back otherwise) and the Tab subtree of every
   * moved shape rides along by the same amount, like a drag. Returns the
   * extra ops; `styles` gets the pin added in place.
   */
  /**
   * Diagram: Tab child `id` dropped with its centre at page-world `centerY`:
   * it moves to that place among its siblings (the column order is the order
   * of the parent's Tab arrows). The arrows from the new slot on are
   * re-created in the new order — same ids, one undo step — and execOps lays
   * the tree out again. Empty when the order does not change.
   */
  private diagramReorderOps(id: string, centerY: number): Op[] {
    const idx = this.getDiagramTreeIndex();
    const up = idx?.parent.get(id);
    if (!idx || !up) return [];
    const page = this.model.requireNode(idx.pageId);
    // Unique: duplicate Tab arrows to one shape would list it twice.
    const sibs = [...new Set(idx.children.get(up) ?? [])];
    const resolve = imageResolver(this.sheet);
    const midOf = (k: string): number => {
      const n = this.model.requireNode(k);
      return page.position.y + (n.style.freeformPosition?.y ?? 0) + measureNode(n, this.measurer, resolve).h / 2;
    };
    // The order the user SEES (top to bottom), which in an older document
    // with hand-placed children need not be the arrow order.
    const others = sibs.filter((k) => k !== id).sort((p, q) => midOf(p) - midOf(q));
    const at = others.filter((k) => midOf(k) < centerY).length;
    const order = [...others.slice(0, at), id, ...others.slice(at)];
    const from = order.findIndex((k, i) => k !== sibs[i]);
    if (from < 0) return [];
    const arrowOf = (k: string): Relationship | undefined =>
      this.sheet.relationships.find((r) => r.tree && r.fromId === up && r.toId === k);
    const live = (ids: string[]): Relationship[] => ids.map(arrowOf).filter((r): r is Relationship => !!r);
    // Deleted last-first, so the undo (inverses replayed last-first)
    // re-creates them in their OLD order.
    return [
      ...live(sibs.slice(from)).reverse().map((r) => makeOp<Op & { type: "deleteRelationship" }>("deleteRelationship", { id: r.id, relationship: r })),
      ...live(order.slice(from)).map((r) => makeOp<Op & { type: "createRelationship" }>("createRelationship", { relationship: r })),
    ];
  }

  /** setStyle ops for a command's moves (see resolveMoveStyles); unchanged shapes get no op. */
  private styleMoveOps(styles: Map<string, Style>): Op[] {
    const ops: Op[] = [];
    for (const [id, style] of this.resolveMoveStyles(styles)) {
      const prev = this.model.requireNode(id).style;
      if (sameStyle(style, prev)) continue; // no empty undo step, no dirty flag
      ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id, style, prev }));
    }
    return ops;
  }

  /**
   * Diagram: the styles a move command (align, distribute, nudge, Inspector
   * X/Y, group drag) really leaves. A Tab child has no place of its own, so
   * its own move is dropped; a moved tree ROOT carries its whole Tab tree by
   * the same amount — selected children included (they used to be skipped
   * AND reset, so the root left them behind).
   */
  private resolveMoveStyles(styles: Map<string, Style>): Map<string, Style> {
    const idx = this.getDiagramTreeIndex();
    if (!idx) return styles;
    const out = new Map(styles);
    const onPage = (id: string): MindNode | undefined => {
      const n = this.model.node(id);
      return n?.parentId === idx.pageId ? n : undefined;
    };
    for (const [id, style] of styles) {
      const n = onPage(id);
      if (n && idx.parent.has(id)) out.set(id, { ...style, freeformPosition: n.style.freeformPosition });
    }
    for (const [id, style] of styles) {
      const n = onPage(id);
      if (!n || idx.parent.has(id)) continue;
      const from = n.style.freeformPosition, to = style.freeformPosition;
      if (!from || !to || (from.x === to.x && from.y === to.y)) continue;
      const dx = to.x - from.x, dy = to.y - from.y;
      for (const fid of this.diagramFollowers(id)) {
        const f = this.model.requireNode(fid), at = f.style.freeformPosition;
        if (!at) continue;
        out.set(fid, { ...(out.get(fid) ?? f.style), freeformPosition: { x: at.x + dx, y: at.y + dy } });
      }
    }
    return out;
  }

  /** Put the riding shapes back where they were before the drag. */
  private restoreFollowers(d: { followers: { id: string; style: Style }[] }): void {
    for (const f of d.followers) {
      const n = this.model.node(f.id);
      if (n) n.style = { ...f.style };
    }
  }

  /** A node drag started: capture the pre-drag position for the final op. */
  beginNodeDrag(nodeId: string): void {
    const node = this.model.node(nodeId);
    if (!node) return;
    const followers = this.diagramFollowers(nodeId).map((id) => ({ id, style: { ...this.model.requireNode(id).style } }));
    this.nodeDragState = { nodeId, origPos: { ...node.position }, origStyle: { ...node.style }, followers };
  }

  /**
   * Live position during the drag. The layout runs SYNCHRONOUSLY (the 30ms
   * debounce of scheduleLayout would starve during a continuous drag — the
   * subtree would never follow until the pointer stops); manual is set
   * transiently so applyLayout does not snap the node back to its slot.
   */
  setNodeDragDraft(nodeId: string, worldX: number, worldY: number): void {
    const node = this.model.node(nodeId);
    if (!node) return;
    if (freeformOwner(this.sheet, nodeId) && node.parentId) {
      const parent = this.model.requireNode(node.parentId);
      node.style = { ...node.style, freeformPosition: { x: worldX - parent.position.x, y: worldY - parent.position.y } };
      const d = this.nodeDragState;
      const from = d?.nodeId === nodeId ? d.origStyle.freeformPosition : undefined;
      if (d && from) {
        const dx = worldX - parent.position.x - from.x, dy = worldY - parent.position.y - from.y;
        for (const f of d.followers) {
          const n = this.model.node(f.id), at = f.style.freeformPosition;
          if (n && at) n.style = { ...n.style, freeformPosition: { x: at.x + dx, y: at.y + dy } };
        }
      }
    }
    // Leaving an orbit preview for a free drag: the topic is no longer on its parent.
    const d0 = this.nodeDragState;
    if (d0?.nodeId === nodeId && node.style.orbit !== d0.origStyle.orbit) node.style = { ...node.style, orbit: d0.origStyle.orbit };
    node.position = { ...node.position, x: worldX, y: worldY, manual: true };
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  /** Restore the pre-drag position (the drag left the free-position zone). */
  resetNodeDragDraft(nodeId: string): void {
    const d = this.nodeDragState;
    if (!d || d.nodeId !== nodeId) return;
    const node = this.model.node(nodeId);
    if (!node) return;
    node.position = { ...d.origPos };
    node.style = { ...d.origStyle };
    this.restoreFollowers(d);
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  /**
   * End of the drag: restore the model to the pre-drag state, then commit
   * through dropAt — its ops therefore carry `prev: origPos` (undo restores
   * exactly) and releaseManualPosition sees the ORIGINAL manual flag.
   *
   * The tree is then settled SYNCHRONOUSLY: dropAt's execOps only schedules
   * the 30ms-debounced layout, and waiting for it would (a) leave the
   * released subtree detached from its new position for a few frames (the
   * release glitch) and (b) let a late reflow fire while the user has
   * already moved on — e.g. clicking another node that then visibly shifts.
   */
  commitNodeDrag(draggedId: string, targetId: string | null, mode: "child" | "before" | "after" | "floating" | "orbit", worldX: number, worldY: number): void {
    const d = this.nodeDragState;
    this.nodeDragState = null;
    if (d) {
      const node = this.model.node(d.nodeId);
      if (node) { node.position = { ...d.origPos }; node.style = { ...d.origStyle }; }
      this.restoreFollowers(d);
    }
    this.dropAt(draggedId, targetId, mode, worldX, worldY);
    if (this.layoutTimer) {
      clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  /**
   * The press ended without a drop: put the topic back and forget the drag.
   * A plain click moved nothing, so it costs no layout and no repaint.
   */
  cancelNodeDrag(): void {
    const d = this.nodeDragState;
    this.nodeDragState = null;
    if (this.state.drop) this.setDrop(null);
    const node = d ? this.model.node(d.nodeId) : undefined;
    if (!d || !node) return;
    const untouched =
      node.position.x === d.origPos.x &&
      node.position.y === d.origPos.y &&
      node.position.manual === d.origPos.manual &&
      node.style.freeformPosition === d.origStyle.freeformPosition &&
      node.style.orbit === d.origStyle.orbit;
    if (untouched) return;
    node.position = { ...d.origPos };
    node.style = { ...d.origStyle };
    this.restoreFollowers(d);
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  /**
   * A multi-selection that lives inside ONE freeform canvas, reduced to the
   * items that move: a selected topic whose ancestor is also selected rides
   * along with it (offsets are parent-relative), so moving both would move it
   * twice. Null when the selection is not such a group.
   */
  freeformGroup(ids: string[]): { canvasId: string; roots: string[] } | null {
    if (ids.length < 2) return null;
    const canvasId = freeformOwner(this.sheet, ids[0]);
    if (!canvasId || ids.some((id) => freeformOwner(this.sheet, id) !== canvasId || this.model.node(id)?.style.chartNote)) return null;
    const set = new Set(ids);
    const roots = ids.filter((id) => {
      let p = this.model.node(id)?.parentId;
      while (p && p !== canvasId) {
        if (set.has(p)) return false;
        p = this.model.node(p)?.parentId;
      }
      return true;
    });
    return { canvasId, roots };
  }

  /** The selected items of one canvas that arrange together (a selected item's descendants ride along). */
  private arrangeRoots(): string[] {
    const sel = this.state.selection;
    if (sel.length === 1) return freeformOwner(this.sheet, sel[0]) ? sel : [];
    return this.freeformGroup(sel)?.roots ?? [];
  }

  /** Move each item so its box lands at (x, y) in canvas coordinates; one batch. */
  private placeItems(targets: Map<string, { x: number; y: number }>): void {
    const styles = new Map<string, Style>();
    for (const [id, to] of targets) {
      const n = this.model.node(id), g = this.itemGeometry(id);
      const parent = n?.parentId ? this.model.node(n.parentId) : undefined;
      if (!n || !g || !parent) continue;
      if (Math.round(to.x) === g.x && Math.round(to.y) === g.y) continue;
      const at = freeformOffset(n, parent.childrenIds.indexOf(id));
      styles.set(id, { ...n.style, freeformPosition: { x: Math.round(at.x + to.x - g.x), y: Math.round(at.y + to.y - g.y) } });
    }
    if (!styles.size) return;
    this.execOps(this.styleMoveOps(styles));
    this.settleLayoutNow();
  }

  /** Align the selected canvas items (draw.io's Arrange > Align): to the selection's own edge or centre. */
  alignSelection(edge: "left" | "center" | "right" | "top" | "middle" | "bottom"): void {
    const items = this.arrangeRoots().map((id) => ({ id, g: this.itemGeometry(id)! })).filter((i) => i.g);
    if (items.length < 2) return;
    const minX = Math.min(...items.map((i) => i.g.x)), maxX = Math.max(...items.map((i) => i.g.x + i.g.w));
    const minY = Math.min(...items.map((i) => i.g.y)), maxY = Math.max(...items.map((i) => i.g.y + i.g.h));
    const targets = new Map<string, { x: number; y: number }>();
    for (const { id, g } of items) {
      const x = edge === "left" ? minX : edge === "right" ? maxX - g.w : edge === "center" ? (minX + maxX) / 2 - g.w / 2 : g.x;
      const y = edge === "top" ? minY : edge === "bottom" ? maxY - g.h : edge === "middle" ? (minY + maxY) / 2 - g.h / 2 : g.y;
      targets.set(id, { x, y });
    }
    this.placeItems(targets);
  }

  /** Equal gaps between the selected items, keeping the outermost two where they are. */
  distributeSelection(axis: "h" | "v"): void {
    const items = this.arrangeRoots().map((id) => ({ id, g: this.itemGeometry(id)! })).filter((i) => i.g);
    if (items.length < 3) return;
    const pos = (g: { x: number; y: number }): number => (axis === "h" ? g.x : g.y);
    const len = (g: { w: number; h: number }): number => (axis === "h" ? g.w : g.h);
    items.sort((a, b) => pos(a.g) - pos(b.g));
    const first = items[0].g, last = items[items.length - 1].g;
    const total = pos(last) + len(last) - pos(first);
    const gap = (total - items.reduce((sum, i) => sum + len(i.g), 0)) / (items.length - 1);
    const targets = new Map<string, { x: number; y: number }>();
    let at = pos(first);
    for (const { id, g } of items) {
      targets.set(id, axis === "h" ? { x: at, y: g.y } : { x: g.x, y: at });
      at += len(g) + gap;
    }
    this.placeItems(targets);
  }

  /** Bring the selected canvas items in front of their siblings, or send them behind (draw order). */
  reorderSelection(where: "front" | "back"): void {
    const roots = this.arrangeRoots();
    const ops: Op[] = [];
    const ordered = where === "front" ? roots : [...roots].reverse();
    for (const id of ordered) {
      const n = this.model.node(id);
      const parent = n?.parentId ? this.model.node(n.parentId) : undefined;
      if (!n || !parent) continue;
      const from = parent.childrenIds.indexOf(id);
      const to = where === "front" ? parent.childrenIds.length - 1 : 0;
      if (from === to) continue;
      const op = makeOp<Op & { type: "moveNode" }>("moveNode", { id, fromParentId: parent.id, fromIndex: from, toParentId: parent.id, toIndex: to });
      ops.push(op);
      // Later ops read the order this one leaves.
      parent.childrenIds.splice(from, 1);
      parent.childrenIds.splice(to, 0, id);
    }
    // Undo the preview splices: execOps applies the same moves itself.
    for (const op of [...ops].reverse()) {
      const m = op as Op & { type: "moveNode" };
      const parent = this.model.requireNode(m.toParentId!);
      parent.childrenIds.splice(m.toIndex, 1);
      parent.childrenIds.splice(m.fromIndex, 0, m.id);
    }
    if (!ops.length) return;
    this.execOps(ops);
    this.settleLayoutNow();
  }

  /** True when the selection is items of one freeform canvas (the arrows nudge them). */
  canNudgeSelection(): boolean {
    const sel = this.state.selection;
    if (sel.length === 0 || this.state.editingId) return false;
    if (sel.length === 1) return !!freeformOwner(this.sheet, sel[0]) && !this.model.node(sel[0])?.style.chartNote;
    return !!this.freeformGroup(sel);
  }

  /** Move the selected canvas items by (dx, dy) in one undo step; the canvas grows if they cross an edge. */
  nudgeSelection(dx: number, dy: number): void {
    const sel = this.state.selection;
    const roots = sel.length === 1 ? sel : this.freeformGroup(sel)?.roots ?? [];
    const styles = new Map<string, Style>();
    for (const id of roots) {
      const n = this.model.node(id);
      const parent = n?.parentId ? this.model.node(n.parentId) : undefined;
      if (!n || !parent || !freeformOwner(this.sheet, id)) continue;
      const at = freeformOffset(n, parent.childrenIds.indexOf(id));
      styles.set(id, { ...n.style, freeformPosition: { x: at.x + dx, y: at.y + dy } });
    }
    if (!styles.size) return;
    this.execOps(this.styleMoveOps(styles));
    this.settleLayoutNow();
  }

  /**
   * Exact geometry of a canvas item (the Inspector's X / Y / W / H): X and Y
   * from the canvas's top-left corner, W and H the box. Setting W or H fixes
   * both sides, so a text item becomes a box of that size.
   */
  itemGeometry(id: string): { x: number; y: number; w: number; h: number } | null {
    const n = this.model.node(id);
    const canvasId = freeformOwner(this.sheet, id);
    const canvas = canvasId ? this.model.node(canvasId) : undefined;
    if (!n || !canvas) return null;
    const size = measureNode(n, this.measurer, imageResolver(this.sheet));
    return { x: Math.round(n.position.x - canvas.position.x), y: Math.round(n.position.y - canvas.position.y), w: Math.round(size.w), h: Math.round(size.h) };
  }

  setItemGeometry(id: string, patch: Partial<{ x: number; y: number; w: number; h: number }>): void {
    const n = this.model.node(id);
    const now = this.itemGeometry(id);
    const parent = n?.parentId ? this.model.node(n.parentId) : undefined;
    if (!n || !now || !parent) return;
    const at = freeformOffset(n, parent.childrenIds.indexOf(id));
    const style: Style = { ...n.style };
    if (patch.x !== undefined || patch.y !== undefined) {
      style.freeformPosition = { x: at.x + ((patch.x ?? now.x) - now.x), y: at.y + ((patch.y ?? now.y) - now.y) };
    }
    if (patch.w !== undefined || patch.h !== undefined) {
      style.width = Math.max(16, Math.round(patch.w ?? now.w));
      style.height = Math.max(16, Math.round(patch.h ?? now.h));
    }
    this.execOps(this.styleMoveOps(new Map([[id, style]])));
    this.settleLayoutNow();
  }

  /**
   * Item corner resize (draw.io): the corner follows the pointer, the
   * opposite corner stays, width AND height change. Shift keeps the shape's
   * proportions. A live draft, one undo step on release.
   */
  private itemResize: { id: string; corner: "nw" | "ne" | "sw" | "se" | "n" | "s" | "w" | "e"; style: Style; runs?: TextRun[]; w: number; h: number; at: { x: number; y: number }; g: { x: number; y: number } } | null = null;

  beginItemResize(id: string, corner: "nw" | "ne" | "sw" | "se" | "n" | "s" | "w" | "e"): void {
    const n = this.model.node(id);
    const g = this.itemGeometry(id);
    const parent = n?.parentId ? this.model.node(n.parentId) : undefined;
    if (!n || !g || !parent) return;
    const runs = n.titleRuns ? n.titleRuns.map((run) => ({ ...run })) : undefined;
    this.itemResize = { id, corner, style: n.style, runs, w: g.w, h: g.h, at: freeformOffset(n, parent.childrenIds.indexOf(id)), g: { x: g.x, y: g.y } };
  }

  setItemResizeDraft(dx: number, dy: number, keepRatio = false, snap = 0, freeTransform = false): void {
    const r = this.itemResize;
    const n = r ? this.model.node(r.id) : undefined;
    if (!r || !n) return;
    const west = r.corner === "nw" || r.corner === "sw" || r.corner === "w";
    const east = r.corner === "ne" || r.corner === "se" || r.corner === "e";
    const north = r.corner === "nw" || r.corner === "ne" || r.corner === "n";
    const south = r.corner === "sw" || r.corner === "se" || r.corner === "s";
    const isEdge = r.corner === "n" || r.corner === "s" || r.corner === "w" || r.corner === "e";
    let w = west || east ? Math.max(16, r.w + (west ? -dx : dx)) : r.w;
    let h = north || south ? Math.max(16, r.h + (north ? -dy : dy)) : r.h;
    const computeScale = (): { fx: number; fy: number } => {
      if (keepRatio && !isEdge) {
        const k = (w >= r.w || h >= r.h) ? Math.max(w / r.w, h / r.h) : Math.min(w / r.w, h / r.h);
        return { fx: k, fy: k };
      }
      if (snap > 0) {
        // The moving edges land on the canvas grid, as for any other item.
        const q = (v: number): number => Math.round(v / snap) * snap;
        if (west || east) w = Math.max(16, west ? r.g.x + r.w - q(r.g.x + r.w - w) : q(r.g.x + w) - r.g.x);
        if (north || south) h = Math.max(16, north ? r.g.y + r.h - q(r.g.y + r.h - h) : q(r.g.y + h) - r.g.y);
      }
      return { fx: w / r.w, fy: h / r.h };
    };
    if (isBarePicture({ ...n, style: r.style })) {
      // A bare picture: the handles size the image itself. Off its aspect
      // ratio it keeps an explicit height (a stretch); on it, none.
      const { fx, fy } = computeScale();
      const iw = Math.max(4, Math.round(r.w * fx)), ih = Math.max(4, Math.round(r.h * fy));
      const nat = imageResolver(this.sheet)(r.style.image!);
      const natH = nat && nat.w > 0 ? (iw * nat.h) / nat.w : ih;
      n.style = {
        ...r.style,
        imageWidth: iw,
        imageHeight: Math.abs(ih - natH) < 1 ? undefined : ih,
        freeformPosition: { x: Math.round(r.at.x + (west ? r.w - iw : 0)), y: Math.round(r.at.y + (north ? r.h - ih : 0)) },
      };
      applyLayout(this.sheet, false, this.measurer);
      this.notify();
      return;
    }
    if (freeTransform && isFreeTransform(this.sheet, { ...n, style: r.style })) {
      // Photoshop-style free transform (Ctrl+drag): see freeTransformStyle.
      const { fx, fy } = computeScale();
      const ft = freeTransformStyle(r.style, r.runs, r.w, r.h, fx, fy);
      const nextStyle = ft.style;
      n.titleRuns = ft.runs;
      n.style = nextStyle;
      const measured = measureNode(n, this.measurer, imageResolver(this.sheet));
      n.style = {
        ...nextStyle,
        freeformPosition: { x: Math.round(r.at.x + (west ? r.w - measured.w : 0)), y: Math.round(r.at.y + (north ? r.h - measured.h : 0)) },
      };
      applyLayout(this.sheet, false, this.measurer);
      this.notify();
      return;
    }
    // Normal resize drag: change width/height and reflow wrapped text without
    // changing fontSize or stretching.
    n.titleRuns = r.runs;
    if (keepRatio && !isEdge && r.w > 0 && r.h > 0) {
      const k = (w >= r.w || h >= r.h) ? Math.max(w / r.w, h / r.h) : Math.min(w / r.w, h / r.h);
      w = Math.max(16, r.w * k); h = Math.max(16, r.h * k);
    } else if (snap > 0) {
      // The moving edges land on the canvas grid (measured from its corner).
      const q = (v: number): number => Math.round(v / snap) * snap;
      if (west || east) w = Math.max(16, west ? r.g.x + r.w - q(r.g.x + r.w - w) : q(r.g.x + w) - r.g.x);
      if (north || south) h = Math.max(16, north ? r.g.y + r.h - q(r.g.y + r.h - h) : q(r.g.y + h) - r.g.y);
    }
    const sx = r.style.textScaleX ?? 1;
    const sy = r.style.textScaleY ?? 1;
    const nextStyle: Style = { ...r.style };
    if (west || east) nextStyle.width = Math.max(16, Math.round(w / sx));
    if (north || south) nextStyle.height = Math.max(16, Math.round(h / sy));
    n.style = nextStyle;
    const measured = measureNode(n, this.measurer, imageResolver(this.sheet));
    n.style = {
      ...nextStyle,
      freeformPosition: { x: Math.round(r.at.x + (west ? r.w - measured.w : 0)), y: Math.round(r.at.y + (north ? r.h - measured.h : 0)) },
    };
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  commitItemResize(): void {
    const r = this.itemResize;
    this.itemResize = null;
    const n = r ? this.model.node(r.id) : undefined;
    if (!r || !n) return;
    const style = n.style;
    const runs = n.titleRuns;
    n.style = r.style;
    n.titleRuns = r.runs;
    const styleChanged = JSON.stringify(style) !== JSON.stringify(r.style);
    const runsChanged = JSON.stringify(runs) !== JSON.stringify(r.runs);
    if (!styleChanged && !runsChanged) {
      applyLayout(this.sheet, false, this.measurer);
      this.notify();
      return;
    }
    const ops: Op[] = [];
    if (styleChanged) ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id: r.id, style, prev: r.style }));
    if (runsChanged) ops.push(makeOp<Op & { type: "setTitle" }>("setTitle", { id: r.id, title: n.title, prev: n.title, titleRuns: runs, prevRuns: r.runs }));
    this.execOps(ops);
    this.settleLayoutNow();
  }

  cancelItemResize(): void {
    const r = this.itemResize;
    this.itemResize = null;
    const n = r ? this.model.node(r.id) : undefined;
    if (!r || !n) return;
    n.style = r.style;
    n.titleRuns = r.runs;
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  private itemRotate: { id: string; style: Style; baseDeg: number } | null = null;

  beginItemRotate(id: string): void {
    const n = this.model.node(id);
    if (!n) return;
    this.itemRotate = { id, style: n.style, baseDeg: n.style.rotation ?? 0 };
  }

  setItemRotateDraft(deltaDeg: number, snap15 = false): void {
    const r = this.itemRotate;
    const n = r ? this.model.node(r.id) : undefined;
    if (!r || !n) return;
    let deg = r.baseDeg + deltaDeg;
    if (snap15) deg = Math.round(deg / 15) * 15;
    const norm = ((Math.round(deg) % 360) + 360) % 360;
    n.style = { ...r.style, rotation: norm === 0 ? undefined : norm };
    this.notify();
  }

  commitItemRotate(): void {
    const r = this.itemRotate;
    this.itemRotate = null;
    const n = r ? this.model.node(r.id) : undefined;
    if (!r || !n) return;
    const style = n.style;
    n.style = r.style;
    if (style.rotation === r.style.rotation) {
      this.notify();
      return;
    }
    this.execOps([makeOp<Op & { type: "setStyle" }>("setStyle", { id: r.id, style, prev: r.style })]);
  }

  cancelItemRotate(): void {
    const r = this.itemRotate;
    this.itemRotate = null;
    const n = r ? this.model.node(r.id) : undefined;
    if (!r || !n) return;
    n.style = r.style;
    this.notify();
  }

  private groupDragState: { roots: string[]; orig: Map<string, Style>; start: Map<string, { x: number; y: number }> } | null = null;

  /** The drag delta that puts the grabbed item's top-left corner on the canvas grid. */
  snapGroupDelta(anchorId: string, dx: number, dy: number, snap: number): { dx: number; dy: number } {
    const g0 = this.groupDragState?.start.get(anchorId);
    if (!g0 || snap <= 0) return { dx, dy };
    return { dx: Math.round((g0.x + dx) / snap) * snap - g0.x, dy: Math.round((g0.y + dy) / snap) * snap - g0.y };
  }

  /**
   * Capture the group's pre-drag styles. It may go past any edge of its
   * canvas: on release the canvas grows on that side (execOps).
   */
  beginGroupDrag(ids: string[]): void {
    const group = this.freeformGroup(ids);
    if (!group || !this.model.node(group.canvasId)) { this.groupDragState = null; return; }
    const orig = new Map<string, Style>();
    const start = new Map<string, { x: number; y: number }>();
    for (const id of ids) {
      const n = this.model.node(id);
      if (!n) continue;
      if (group.roots.includes(id)) orig.set(id, n.style);
      const g = this.itemGeometry(id);
      if (g) start.set(id, { x: g.x, y: g.y });
    }
    this.groupDragState = { roots: group.roots, orig, start };
  }

  private groupStyles(cx: number, cy: number): Map<string, Style> {
    const d = this.groupDragState!;
    const out = new Map<string, Style>();
    for (const id of d.roots) {
      const node = this.model.requireNode(id);
      const style = d.orig.get(id)!;
      const parent = node.parentId ? this.model.node(node.parentId) : undefined;
      const base = style.freeformPosition ?? freeformOffset(node, parent ? parent.childrenIds.indexOf(id) : 0);
      out.set(id, { ...style, freeformPosition: { x: base.x + cx, y: base.y + cy } });
    }
    return out;
  }

  /** Live preview: the group follows the pointer; no op, no history. */
  setGroupDragDraft(dx: number, dy: number): void {
    if (!this.groupDragState) return;
    for (const [id, style] of this.groupStyles(dx, dy)) this.model.requireNode(id).style = style;
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  /** Release: one batch, so one Ctrl+Z puts every item back; execOps grows the canvas. */
  commitGroupDrag(dx: number, dy: number): void {
    const d = this.groupDragState;
    if (!d) return;
    const next = this.groupStyles(dx, dy);
    this.groupDragState = null;
    const ops: Op[] = [];
    const groupStylesOut = new Map<string, Style>();
    const moved: { id: string; box: Box }[] = [];
    const resolve = imageResolver(this.sheet);
    for (const id of d.roots) {
      const node = this.model.node(id);
      if (!node) continue;
      node.style = d.orig.get(id)!;
      const style = next.get(id)!;
      if (style.freeformPosition?.x === node.style.freeformPosition?.x && style.freeformPosition?.y === node.style.freeformPosition?.y) continue;
      groupStylesOut.set(id, style);
    }
    // Diagram: Tab children go back to their slots, roots carry their trees.
    // Group adoption reads where the items END UP, not where they were
    // dropped (a Tab child that snaps back must not join a group it left).
    const resolved = this.resolveMoveStyles(groupStylesOut);
    for (const id of groupStylesOut.keys()) {
      const node = this.model.requireNode(id), style = resolved.get(id)!;
      const fp = style.freeformPosition;
      const parent = node.parentId ? this.model.node(node.parentId) : undefined;
      if (!parent || !fp || sameStyle(style, node.style)) continue;
      const sz = measureNode(node, this.measurer, resolve);
      moved.push({ id, box: { x: parent.position.x + fp.x, y: parent.position.y + fp.y, w: sz.w, h: sz.h } });
    }
    ops.push(...this.styleMoveOps(groupStylesOut));
    ops.push(...this.groupAdoptOps(moved));
    if (ops.length) this.execOps(ops);
    if (this.layoutTimer) {
      clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  /** The press ended without a move, or Escape: put everything back. */
  cancelGroupDrag(): void {
    const d = this.groupDragState;
    this.groupDragState = null;
    if (!d) return;
    let moved = false;
    for (const id of d.roots) {
      const node = this.model.node(id);
      if (node && node.style !== d.orig.get(id)) { node.style = d.orig.get(id)!; moved = true; }
    }
    if (!moved) return;
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  private boundaryDragState: {
    freeform: { id: string; orig: Style; base: { x: number; y: number } }[];
    positioned: { id: string; orig: Position }[];
    anchor: { x: number; y: number } | null;
  } | null = null;

  /**
   * Capture a group's movable members before dragging its title tab: canvas
   * items (plus diagram followers) move via `freeformPosition`, floating/root
   * topics via `position`. Returns false if no member can be moved.
   */
  beginBoundaryDrag(groupId: string): boolean {
    const g = this.findGroup(groupId);
    if (!g) { this.boundaryDragState = null; return false; }
    const roots = this.topmostIds(g.memberIds.filter((id) => !!this.model.node(id)));
    const allIds = new Set<string>(roots);
    for (const id of roots) {
      for (const fid of this.diagramFollowers(id)) allIds.add(fid);
    }
    const freeform: { id: string; orig: Style; base: { x: number; y: number } }[] = [];
    const positioned: { id: string; orig: Position }[] = [];
    for (const id of allIds) {
      const n = this.model.node(id);
      if (!n || n.id === this.sheet.rootNodeId) continue;
      if (freeformOwner(this.sheet, id) && n.parentId) {
        const parent = this.model.node(n.parentId);
        const base = n.style.freeformPosition ?? freeformOffset(n, parent ? parent.childrenIds.indexOf(id) : 0);
        freeform.push({ id, orig: n.style, base: { x: base.x, y: base.y } });
      } else if (!n.parentId || n.parentId === this.sheet.rootNodeId || this.sheet.structure.structureType === "diagram") {
        positioned.push({ id, orig: { ...n.position } });
      }
    }
    if (freeform.length === 0 && positioned.length === 0) { this.boundaryDragState = null; return false; }
    const firstFf = freeform[0] ? this.itemGeometry(freeform[0].id) : null;
    const anchor = firstFf ? { x: firstFf.x, y: firstFf.y } : positioned[0] ? { x: positioned[0].orig.x, y: positioned[0].orig.y } : null;
    this.boundaryDragState = { freeform, positioned, anchor };
    return true;
  }

  snapBoundaryDelta(dx: number, dy: number, snap: number): { dx: number; dy: number } {
    const a = this.boundaryDragState?.anchor;
    if (!a || snap <= 0) return { dx, dy };
    return { dx: Math.round((a.x + dx) / snap) * snap - a.x, dy: Math.round((a.y + dy) / snap) * snap - a.y };
  }

  setBoundaryDragDraft(dx: number, dy: number): void {
    const d = this.boundaryDragState;
    if (!d) return;
    for (const f of d.freeform) {
      const node = this.model.node(f.id);
      if (node) node.style = { ...f.orig, freeformPosition: { x: f.base.x + dx, y: f.base.y + dy } };
    }
    for (const p of d.positioned) {
      const node = this.model.node(p.id);
      if (node) node.position = { x: p.orig.x + dx, y: p.orig.y + dy, manual: true };
    }
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  private restoreBoundaryDrag(d: NonNullable<EditorStore["boundaryDragState"]>): boolean {
    let changed = false;
    for (const f of d.freeform) {
      const node = this.model.node(f.id);
      if (node && node.style !== f.orig) { node.style = f.orig; changed = true; }
    }
    for (const p of d.positioned) {
      const node = this.model.node(p.id);
      if (node && (node.position.x !== p.orig.x || node.position.y !== p.orig.y || node.position.manual !== p.orig.manual)) {
        node.position = { ...p.orig };
        changed = true;
      }
    }
    return changed;
  }

  commitBoundaryDrag(dx: number, dy: number): void {
    const d = this.boundaryDragState;
    this.boundaryDragState = null;
    if (!d) return;
    this.restoreBoundaryDrag(d);
    const ops: Op[] = [];
    if (dx !== 0 || dy !== 0) {
      // Diagram: a Tab child moved without its tree parent goes back to its
      // slot (execOps lays its tree out again); with its parent it rides along.
      for (const f of d.freeform) {
        ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", {
          id: f.id,
          style: { ...f.orig, freeformPosition: { x: f.base.x + dx, y: f.base.y + dy } },
          prev: f.orig,
        }));
      }
      for (const p of d.positioned) {
        ops.push(makeOp<Op & { type: "setPosition" }>("setPosition", {
          id: p.id,
          x: p.orig.x + dx,
          y: p.orig.y + dy,
          manual: true,
          prev: p.orig,
        }));
      }
    }
    if (ops.length) this.execOps(ops);
    if (this.layoutTimer) {
      clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  cancelBoundaryDrag(): void {
    const d = this.boundaryDragState;
    this.boundaryDragState = null;
    if (!d || !this.restoreBoundaryDrag(d)) return;
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Style / tasks
  // -------------------------------------------------------------------------

  /** A Fill choice turns a text-only freeform item into a visible box. */
  private topicStyle(node: MindNode, patch: Partial<Style>): Style {
    const style = { ...node.style, ...patch };
    if (patch.fill && patch.fill !== "transparent" && patch.shape === undefined && style.shape === "none" && freeformOwner(this.sheet, node.id)) {
      style.shape = "rounded";
    }
    return style;
  }

  setNodeStyle(id: string, patch: Partial<Style>): void {
    const node = this.model.node(id);
    if (!node) return;
    if (typeof patch.fill === "string") addRecentColor(patch.fill);
    this.execOps([makeOp<Op & { type: "setStyle" }>("setStyle", { id, style: this.topicStyle(node, patch), prev: node.style })]);
  }

  /**
   * Paint ONLY the selected topics with `color` — never their descendants
   * (the right-click menu's Change color, and the Inspector's single-topic
   * behaviour when several topics are selected). One batch op, so one Ctrl+Z
   * undoes the whole recolour. The colour is recorded as recently used.
   */
  setSelectionColor(color: string): void {
    const ids = this.state.selection;
    if (ids.length === 0) return;
    const ops: Op[] = [];
    for (const id of ids) {
      const n = this.model.node(id);
      // A code topic is VIEW ONLY (T22): its colours are derived from the
      // theme at paint time, so a colour pick — even inside a multi-selection
      // — must never write a fill onto it.
      if (!n || n.style.code) continue;
      ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id, style: this.topicStyle(n, { fill: color }), prev: n.style }));
    }
    if (ops.length === 0) return;
    addRecentColor(color);
    this.execOps(ops);
  }

  /**
   * Restyle every selected topic in one batch (one Ctrl+Z): the Inspector's
   * Colours section. `patch` may depend on the topic (a container takes a
   * quick style on its header band, a box on its body). A key present with
   * `undefined` clears that field, handing it back to the theme. Code topics
   * are view only and are skipped, as everywhere.
   */
  setSelectionStyle(patch: Partial<Style> | ((n: MindNode) => Partial<Style>), ids: string[] = this.state.selection): void {
    const ops: Op[] = [];
    for (const id of ids) {
      const n = this.model.node(id);
      if (!n || n.style.code) continue;
      const p = typeof patch === "function" ? patch(n) : patch;
      const style = this.topicStyle(n, p);
      for (const [k, v] of Object.entries(p)) if (v === undefined) delete (style as Record<string, unknown>)[k];
      ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id, style, prev: n.style }));
    }
    if (ops.length === 0) return;
    const fill = typeof patch === "function" ? undefined : patch.fill;
    if (typeof fill === "string" && fill !== "transparent") addRecentColor(fill);
    this.execOps(ops);
  }

  /**
   * Set the outline of every selected topic (C1) — one batch, one Ctrl+Z.
   * A key present with `undefined` clears that field, so `resetSelectionBorder`
   * is this call with all three cleared and the topic goes back to the theme's
   * hairline. Code topics (view only, T22) and freeform boards (their frame is
   * the board itself) are skipped, as the colour rows skip them.
   */
  setSelectionBorder(patch: Partial<Pick<Style, "stroke" | "borderWidth" | "borderStyle">>, ids: string[] = this.state.selection): void {
    const ops: Op[] = [];
    for (const id of ids) {
      const n = this.model.node(id);
      if (!n || n.style.code || n.style.freeform) continue;
      const style: Style = { ...n.style, ...patch };
      for (const k of ["stroke", "borderWidth", "borderStyle"] as const) if (style[k] === undefined) delete style[k];
      if (JSON.stringify(style) === JSON.stringify(n.style)) continue;
      ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id, style, prev: n.style }));
    }
    if (ops.length === 0) return;
    if (typeof patch.stroke === "string" && patch.stroke.startsWith("#")) addRecentColor(patch.stroke);
    this.execOps(ops);
  }

  resetSelectionBorder(ids: string[] = this.state.selection): void {
    this.setSelectionBorder({ stroke: undefined, borderWidth: undefined, borderStyle: undefined }, ids);
  }

  /** Quick emphasis for ordinary selected topics, as one reversible gesture. */
  setSelectionTopicSize(choice: "smaller" | "larger" | "normal" | "large" | "heading"): void {
    const steps = [10, 12, 14, 18, 24, 32, 40, 48, 64, 80, 96, 120, 160, 200];
    const presets = { normal: { fontSize: 14, padding: 10, fontWeight: 400 }, large: { fontSize: 80, padding: 16, fontWeight: 600 }, heading: { fontSize: 200, padding: 24, fontWeight: 700 } };
    const ops: Op[] = [];
    for (const id of this.state.selection) {
      const node = this.model.node(id);
      if (!node || node.style.code || node.style.gallery || node.style.freeform || node.style.shapeParts) continue;
      const current = node.style.fontSize ?? 14;
      const preset = choice === "smaller" || choice === "larger" ? null : presets[choice];
      const fontSize = preset?.fontSize ?? (choice === "larger"
        ? steps.find((size) => size > current) ?? Math.max(200, current)
        : [...steps].reverse().find((size) => size < current) ?? Math.min(10, current));
      const ratio = fontSize / current;
      if (!preset && ratio === 1) continue;
      const style = {
        ...node.style,
        ...(preset ?? { fontSize, padding: Math.round((node.style.padding ?? 10) * ratio * 10) / 10 }),
        // Fixed boxes grow too, preventing an enlarged title from being clipped.
        ...(node.style.width !== undefined ? { width: Math.round(node.style.width * ratio) } : {}),
        ...(node.style.height !== undefined ? { height: Math.round(node.style.height * ratio) } : {}),
      };
      if (JSON.stringify(style) !== JSON.stringify(node.style)) ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id, style, prev: node.style }));
      // Pasted headings may carry explicit inline sizes that override the base.
      // Scale those proportionally while preserving all other inline formatting.
      if (ratio !== 1 && node.titleRuns?.some((run) => run.fontSize !== undefined)) {
        const runs = node.titleRuns.map((run) => run.fontSize === undefined ? { ...run } : { ...run, fontSize: Math.round(run.fontSize * ratio * 10) / 10 });
        ops.push(makeOp<Op & { type: "setTitle" }>("setTitle", { id, title: node.title, prev: node.title, titleRuns: runs, prevRuns: node.titleRuns }));
      }
    }
    if (ops.length === 0) return trace.ignored("topic:size", "no eligible topics or already at size limit");
    this.execOps(ops);
    this.settleLayoutNow();
    trace.applied("topic:size", { choice, ops: ops.length });
  }

  /** Clear the explicit fill on the selected topics only (menu "Reset"). */
  resetSelectionColor(): void {
    const ids = this.state.selection;
    if (ids.length === 0) return;
    const ops: Op[] = [];
    for (const id of ids) {
      const n = this.model.node(id);
      if (!n || n.style.code || !n.style.fill) continue;
      ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id, style: { ...n.style, fill: undefined }, prev: n.style }));
    }
    if (ops.length) this.execOps(ops);
  }

  /**
   * Paint this topic and every descendant with `color`. All ops go out as ONE
   * batch, so a single Ctrl+Z undoes the whole recolour — a per-node loop
   * would leave the history with one entry per node and undo one topic at a
   * time. Each op carries its own prev style so undo restores exactly what
   * was there.
   */
  setBranchColor(id: string, color: string): void {
    if (!this.model.node(id)) return;
    addRecentColor(color);
    const ops: Op[] = [];
    // Diagram: the branch is the Tab tree grown from the shape.
    const branch = [...new Set([id, ...this.diagramFollowers(id)].flatMap((b) => this.model.subtreeIds(b)))];
    for (const sid of branch) {
      const n = this.model.node(sid);
      // Code topics are view-only (T22): a branch recolour must skip them,
      // so the block keeps the code surface instead of wearing the branch
      // colour.
      if (!n || n.style.code) continue;
      ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id: sid, style: this.topicStyle(n, { fill: color }), prev: n.style }));
    }
    this.execOps(ops);
  }


  // -------------------------------------------------------------------------
  // Node image (T12-4) — the op carries only the id, never the bytes
  // -------------------------------------------------------------------------

  /**
   * Attach (or remove, with imageId = null) an image reference on a node's
   * slot. `position` picks which of the four edges ("top" = the original
   * behaviour, kept as the default for every pre-existing caller). The op
   * carries the position, so undo/redo touch the same slot.
   */
  setNodeImage(nodeId: string, imageId: string | null, position: ImageSlot = "top"): void {
    const node = this.model.node(nodeId);
    if (!node) return;
    const prevImageId = node.style[slotKey(position)] ?? null;
    if (prevImageId === imageId) return;
    this.execOps([
      makeOp<Op & { type: "setNodeImage" }>("setNodeImage", { nodeId, imageId, prevImageId, position }),
    ]);
    // An image changes the box size, so the same debounce that makes a commit
    // flash makes a pasted image flash: it appears, then the topic grows around
    // it 30ms later. Same reason, same fix.
    this.settleLayoutNow();
  }

  /**
   * Can `targetId` take a picture INTO itself (its top slot, above the text)?
   * Any ordinary shape or topic can; the containers that are not a box with
   * text — a canvas or the diagram page, a chart or gallery (their own grid),
   * a code block, a frame, another bare picture — cannot.
   */
  canTakePicture(targetId: string, pictureId?: string): boolean {
    const t = this.model.node(targetId);
    if (!t || t.id === pictureId) return false;
    const s = t.style;
    return !(s.freeform || s.gallery || s.code || s.frame || s.chartNote || isBarePicture(t) || isDiagramPage(this.sheet, t.id));
  }

  /**
   * A free picture dropped on a shape: it goes INTO the shape, in the top
   * slot above the text (replacing a picture already there), and the free
   * picture is gone — one undo step. Its arrows go with it; a Tab child of
   * the picture stays where it is, unattached.
   */
  dropPictureInto(pictureId: string, targetId: string): boolean {
    const pic = this.model.node(pictureId);
    if (!pic || !isBarePicture(pic) || !this.canTakePicture(targetId, pictureId) || !pic.parentId) return false;
    const target = this.model.requireNode(targetId);
    const imageId = pic.style.image!;
    this.execOps([
      makeOp<Op & { type: "setNodeImage" }>("setNodeImage", { nodeId: targetId, imageId, prevImageId: target.style.image ?? null, position: "top" }),
      ...this.deleteNodeOps([pictureId], false),
    ]);
    this.closeOrphanStudyWindows();
    this.settleLayoutNow();
    this.select(targetId);
    trace.applied("drop:picture-into", { picture: pictureId, target: targetId });
    return true;
  }

  /**
   * Delete the SELECTED image (Backspace/Delete with the image selected):
   * removes only that slot's reference from the node, never the node itself.
   * The attachment card stays (it may be shared; collectOrphans is the GC).
   */
  deleteSelectedImage(): void {
    const nodeId = this.state.imageSel;
    if (!nodeId) return;
    const node = this.model.node(nodeId);
    const slot = this.state.imageSlot ?? "top";
    this.state.imageSel = null;
    this.state.imageSlot = null;
    this.state.gallerySel = null;
    if (!node?.style[slotKey(slot)]) {
      this.notify();
      return;
    }
    this.setNodeImage(nodeId, null, slot);
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Pictures on a topic's border (Style.sideImages, layout/sideImages.ts)
  // -------------------------------------------------------------------------

  /** Told just before topics step aside for a border picture, so the map can
   *  glide to the new layout instead of jumping. */
  onSoftMove: (() => void) | null = null;

  canHaveSideImages(nodeId: string): boolean {
    return canHaveSideImages(this.sheet, nodeId);
  }

  selectSideImage(nodeId: string, index: number): void {
    const list = sideImages(this.model.node(nodeId)?.style ?? {});
    if (index < 0 || index >= list.length) return trace.ignored("select:side-image", "no such picture", { nodeId, index });
    this.commitDraftOnLeave();
    trace.mark("ui", "ui:selection", { sideImage: true, index });
    this.setSelectionTarget({ kind: "sideImage", nodeId, index });
    this.state.editingId = null;
    this.state.pendingInsert = null;
    this.notify();
  }

  /** Delete/Backspace on a border picture: only its place on the topic goes. */
  deleteSelectedSideImage(): void {
    const sel = this.state.sideSel;
    if (!sel) return;
    this.setSelectionTarget({ kind: "none" });
    const node = this.model.node(sel.nodeId);
    const list = node ? sideImages(node.style) : [];
    if (!node || !list[sel.index]) return this.notify();
    this.applySideStyles([[node, withSides(node.style, list.filter((_, i) => i !== sel.index))]]);
    trace.applied("side-image:delete", { nodeId: node.id });
  }

  /** One undo step, then the layout at once, gliding. */
  private applySideStyles(changes: [MindNode, Style][]): void {
    this.onSoftMove?.();
    this.execOps(changes.map(([n, style]) => makeOp<Op & { type: "setStyle" }>("setStyle", { id: n.id, style, prev: n.style })));
    this.settleLayoutNow();
  }

  private newSideImage(id: string, side: ImageSlot, at: number, width?: number): SideImage {
    const card = this.sheet.attachments.find((a) => a.id === id);
    return { id, side, at: Math.max(0, Math.min(1, at)), w: width ?? defaultSideWidth(card?.w ?? 0, card?.h ?? 0) };
  }

  /** Import picture files and hang them on a topic's border, as one undo step. */
  async attachSideImageFiles(nodeId: string, files: (Blob & { name?: string })[], side: ImageSlot, at: number): Promise<{ ok: boolean; reason?: string }> {
    const sheet = this.sheet;
    const cards: AttachmentInfo[] = [];
    let reason: string | undefined;
    for (const file of files) {
      const res = await this.importToCard(file);
      if (res.ok) cards.push(res.card);
      else reason = res.reason;
    }
    if (cards.length === 0) return { ok: false, reason: reason ?? "No picture" };
    const node = this.model.node(nodeId);
    if (this.sheet !== sheet || !node || !this.canHaveSideImages(nodeId)) return { ok: false, reason: "Target topic is no longer open" };
    for (const card of cards) if (!sheet.attachments.some((a) => a.id === card.id)) sheet.attachments.push({ ...card });
    const list = [...sideImages(node.style), ...cards.map((c) => this.newSideImage(c.id, side, at))];
    this.applySideStyles([[node, withSides(node.style, list)]]);
    this.selectSideImage(nodeId, list.length - 1);
    trace.applied("side-image:add", { nodeId, side, count: cards.length });
    return { ok: true };
  }

  /** Carry a picture from inside a topic (an edge slot or a grid cell) onto a border. */
  moveToSide(from: { nodeId: string; slot: ImageSlot } | { nodeId: string; cell: number }, toId: string, side: ImageSlot, at: number): void {
    const source = this.model.node(from.nodeId), target = this.model.node(toId);
    if (!source || !target || !this.canHaveSideImages(toId)) return trace.ignored("side-image:move-in", "no target", { toId });
    let id: string | undefined;
    let left: Style;
    if ("slot" in from) {
      const key = slotKey(from.slot);
      id = source.style[key];
      left = { ...source.style };
      delete left[key];
    } else {
      const g = source.style.gallery;
      const items = this.galleryItems(from.nodeId);
      id = items[from.cell]?.id;
      if (!g || !id) return trace.ignored("side-image:move-in", "no picture in that cell", { ...from });
      if (g.chart) items[from.cell] = { ...items[from.cell], id: "" };
      else if (!g.masonry) items.splice(from.cell, 1);
      const rest = g.masonry ? removeTile(items, from.cell) : items;
      left = { ...source.style, gallery: rest.length > 0 ? { ...g, items: rest } : undefined };
    }
    if (!id) return trace.ignored("side-image:move-in", "no picture there", { nodeId: from.nodeId });
    const base = source.id === target.id ? left : target.style;
    const list = [...sideImages(base), this.newSideImage(id, side, at)];
    const next = withSides(base, list);
    this.applySideStyles(source.id === target.id ? [[target, next]] : [[source, left], [target, next]]);
    this.selectSideImage(toId, list.length - 1);
    trace.applied("side-image:move-in", { from: source.id, to: toId, side });
  }

  private sideDrag: {
    from: { nodeId: string; index: number };
    item: SideImage;
    /** Every topic the drag has written to, with its style before the press. */
    originals: Map<string, Style>;
    to: { nodeId: string; side: ImageSlot; at: number } | null;
  } | null = null;

  beginSideImageDrag(nodeId: string, index: number): void {
    const node = this.model.node(nodeId);
    const item = node ? sideImages(node.style)[index] : undefined;
    if (!node || !item) return trace.ignored("side-image:drag", "no such picture", { nodeId, index });
    this.sideDrag = { from: { nodeId, index }, item, originals: new Map([[nodeId, node.style]]), to: { nodeId, side: item.side, at: item.at } };
  }

  /**
   * The dragged picture hangs at `to` right now, or is in the air (null).
   * Ephemeral: no op until the release. Topics are laid out again only when
   * the picture changes the room they need.
   */
  setSideImageDraft(to: { nodeId: string; side: ImageSlot; at: number } | null): void {
    const d = this.sideDrag;
    if (!d) return;
    const touched = new Set([...d.originals.keys(), ...(to ? [to.nodeId] : [])]);
    const before = this.sideRoomKey(touched);
    for (const [id, style] of d.originals) {
      const n = this.model.node(id);
      if (n) n.style = style;
    }
    const source = this.model.node(d.from.nodeId);
    if (!source) return;
    source.style = withSides(source.style, sideImages(source.style).filter((_, i) => i !== d.from.index));
    const target = to ? this.model.node(to.nodeId) : undefined;
    if (to && target) {
      if (!d.originals.has(target.id)) d.originals.set(target.id, target.style);
      target.style = withSides(target.style, [...sideImages(target.style), { ...d.item, side: to.side, at: to.at }]);
    }
    d.to = to && target ? to : null;
    this.setSelectionTarget(target ? { kind: "sideImage", nodeId: target.id, index: sideImages(target.style).length - 1 } : { kind: "none" });
    if (this.sideRoomKey(touched) !== before) {
      this.onSoftMove?.();
      this.applyLayoutTraced(false);
    }
    this.notify();
  }

  /** What the layout reads of these topics' border pictures. */
  private sideRoomKey(ids: Iterable<string>): string {
    const resolve = imageResolver(this.sheet);
    const parts: number[] = [];
    for (const id of ids) {
      const n = this.model.node(id);
      if (!n) continue;
      const size = measureNode(n, this.measurer, resolve);
      for (const o of [sideOutsets(size, n, resolve), connectorCovers(size, n, resolve)]) parts.push(o.left, o.right, o.top, o.bottom);
    }
    return parts.join();
  }

  /** Release: hang it where it is, or put it back when it is in the air. */
  commitSideImageDrag(): void {
    const d = this.sideDrag;
    if (!d) return;
    if (!d.to) return this.cancelSideImageDrag();
    this.sideDrag = null;
    const ops: Op[] = [];
    for (const [id, prev] of d.originals) {
      const n = this.model.node(id);
      if (n && !sameStyle(n.style, prev)) ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id, style: { ...n.style }, prev }));
    }
    if (ops.length === 0) return this.notify();
    this.onSoftMove?.();
    this.execOps(ops);
    this.settleLayoutNow();
    trace.applied("side-image:move", { from: d.from.nodeId, to: d.to.nodeId, side: d.to.side });
  }

  cancelSideImageDrag(): void {
    const d = this.sideDrag;
    this.sideDrag = null;
    if (!d) return;
    // A plain click on the picture moved nothing.
    if ([...d.originals].every(([id, style]) => this.model.node(id)?.style === style)) return;
    this.onSoftMove?.();
    for (const [id, style] of d.originals) {
      const n = this.model.node(id);
      if (n) n.style = style;
    }
    this.setSelectionTarget({ kind: "sideImage", ...d.from });
    this.settleLayoutNow();
  }

  /** Live width of a border picture; beginImageResize / commitImageResize bracket it. */
  setSideImageWidthDraft(nodeId: string, index: number, width: number): void {
    const node = this.model.node(nodeId);
    const list = node ? sideImages(node.style) : [];
    if (!node || !list[index]) return;
    const w = Math.max(SIDE_IMAGE_MIN, Math.min(SIDE_IMAGE_MAX, Math.round(width)));
    if (list[index].w === w) return;
    node.style = withSides(node.style, list.map((s, i) => (i === index ? { ...s, w } : s)));
    this.scheduleLayout(false);
    this.notify();
  }

  /**
   * Attach an image that arrived as a FILE on a paste event.
   *
   * `navigator.clipboard.read()` — the only thing `paste()` looks at — exposes
   * web formats, so an image copied from the file manager reaches it as an item
   * with an empty `types` array and is dropped without a trace of an image ever
   * being on the clipboard. The same picture arrives intact on the paste
   * event's DataTransfer, which is where this comes from.
   *
   * Always the TOP slot: a keystroke cannot be aimed at a side, unlike a drop.
   *
   * Safe to race with `paste()`: assets are addressed by the SHA-256 of their
   * bytes, so both paths resolve to the same id and `setNodeImage` no-ops the
   * second one.
   */
  async pasteImageFile(file: Blob & { name?: string }, anchorId?: string | null): Promise<boolean> {
    const node = this.imagePasteTarget(anchorId);
    if (!node) {
      trace.ignored("paste:image", "no node selected");
      this.toast("Select a topic to paste the picture into");
      return false;
    }
    const res = await this.attachImageFile(node.id, file);
    if (!res.ok && res.reason) this.toast(`Could not paste the picture — ${res.reason}`);
    return res.ok;
  }

  /**
   * Where a pasted picture goes. Unlike text (clipboardTarget), the selected
   * item itself, not the canvas holding it: a chart or gallery inside a
   * canvas takes the picture into its grid, and any other item gets it as a
   * free picture beside it (attachImageFile). With nothing selected, a
   * diagram's page takes it — a diagram IS one canvas, so there is always
   * somewhere to put it.
   */
  private imagePasteTarget(anchorId?: string | null): MindNode | undefined {
    if (anchorId) return this.model.node(anchorId);
    const selected = this.selectionNode ?? (this.state.imageSel ? this.model.node(this.state.imageSel) : undefined);
    if (selected) return selected;
    const page = this.diagramPageId();
    return page ? this.model.node(page) : undefined;
  }

  /**
   * Move a node's image reference to another node's slot (image drag & drop).
   * `fromSlot` is the slot the user grabbed, `toPosition` the side they
   * dropped on. Both reference changes are ONE undoable batch: undo restores
   * the image to its original slot. After the move the image on the TARGET
   * stays selected.
   *
   * Same node, different slot is a real move (top → left on one topic): only
   * the same slot on the same node is a no-op. Before the side slots existed
   * every same-node drop was necessarily a no-op, which is where the older
   * `fromNodeId === toNodeId` guard came from.
   */
  assignImageToNode(fromNodeId: string, toNodeId: string, toPosition: ImageSlot = "top", fromSlot: ImageSlot = "top"): void {
    if (fromNodeId === toNodeId && fromSlot === toPosition) return;
    const from = this.model.node(fromNodeId);
    const to = this.model.node(toNodeId);
    if (!from || !to) return;
    const fromKey = slotKey(fromSlot);
    const toKey = slotKey(toPosition);
    const imageId = from.style[fromKey] ?? null;
    if (!imageId) return;
    const ops: Op[] = [];
    const prevFrom = from.style[fromKey] ?? null;
    const prevTo = to.style[toKey] ?? null;
    if (prevFrom !== prevTo) {
      ops.push(
        makeOp<Op & { type: "setNodeImage" }>("setNodeImage", { nodeId: fromNodeId, imageId: null, prevImageId: prevFrom, position: fromSlot })
      );
      ops.push(
        makeOp<Op & { type: "setNodeImage" }>("setNodeImage", { nodeId: toNodeId, imageId, prevImageId: prevTo, position: toPosition })
      );
      this.execOps(ops);
      this.settleLayoutNow();
    }
    this.selectImage(toNodeId, toPosition);
  }

  /**
   * Attach an imported image: register its metadata card (idempotent,
   * content-addressed — the same image shared by N nodes has one card) and
   * reference it from the node in a single undoable op. The card is NOT
   * removed by undo: it may be shared, and collectOrphans is the GC.
   */
  attachImage(nodeId: string, card: AttachmentInfo, position: ImageSlot = "top"): void {
    if (!this.sheet.attachments.some((a) => a.id === card.id)) {
      this.sheet.attachments.push({ ...card });
    }
    this.setNodeImage(nodeId, card.id, position);
  }

  moveImageIntoFreeform(fromId: string, slot: ImageSlot, canvasId: string, x: number, y: number): void {
    const source = this.model.node(fromId), canvas = this.model.node(canvasId);
    const imageId = source?.style[slotKey(slot)];
    if (!source || !canvas?.style.freeform || !imageId) return;
    const id = uid("n");
    const offset = { x: Math.max(FREEFORM_PADDING, x - canvas.position.x), y: Math.max(FREEFORM_HEADER + FREEFORM_PADDING, y - canvas.position.y) };
    this.execOps([
      makeOp<Op & { type: "createNode" }>("createNode", {
        id, nodeType: "subtopic", parentId: canvasId, index: canvas.childrenIds.length,
        title: "", titleRuns: [], style: { image: imageId, imageWidth: source.style.imageWidth ?? 180, freeformPosition: offset },
        position: { x, y, manual: false },
      }),
      makeOp<Op & { type: "setNodeImage" }>("setNodeImage", { nodeId: fromId, imageId: null, prevImageId: imageId, position: slot }),
    ]);
    this.settleLayoutNow(); this.select(id);
  }

  /**
   * Full import+attach flow (T13-2): validate, import in the worker, store
   * the three levels in the AssetStore, then reference the node. Every
   * rejection says why (rule §4bis of AGENT_GUIDE).
   */
  async attachImageFile(nodeId: string, file: Blob & { name?: string }, position: ImageSlot = "top"): Promise<{ ok: boolean; reason?: string }> {
    const sheet = this.sheet;
    if (this.model.node(nodeId)?.style.gallery?.chart) {
      // A picture pasted onto a chart goes INTO the board: the selected slot
      // if one of this chart's is selected — read now, before the import
      // awaits and the user clicks elsewhere — or else the first empty one.
      const sel = this.state.gallerySel;
      const at = sel && sel.nodeId === nodeId ? sel.index : undefined;
      const res = await this.fillChartSlots(nodeId, [file], at);
      return res.added > 0 ? { ok: true } : { ok: false, reason: res.reason };
    }
    if (this.model.node(nodeId)?.style.gallery) {
      // A gallery takes the picture into its grid, wherever it sits — inside
      // a canvas (every diagram shape is) it used to become a loose picture
      // next to it, and on the map it went into the topic's edge slot.
      const res = await this.addGalleryImageFiles(nodeId, [file]);
      return res.added > 0 ? { ok: true } : { ok: false, reason: res.reason };
    }
    const res = await this.importToCard(file);
    if (!res.ok) return { ok: false, reason: res.reason };
    if (this.sheet !== sheet || !this.model.node(nodeId)) return { ok: false, reason: "Target topic is no longer open" };
    this.placeImageCard(nodeId, res.card, position);
    trace.applied("drop:image", { bytes: res.card.bytes, w: res.card.w, h: res.card.h });
    return { ok: true };
  }

  /**
   * Put a picture that is already in the asset store where a paste or drop on
   * `nodeId` puts it: into the item itself when it can hold one, else a free
   * picture of its canvas (under the pointer, or just past the item).
   */
  private placeImageCard(nodeId: string, card: AttachmentInfo, position: ImageSlot = "top"): void {
    const sheet = this.sheet;
    const res = { card };
    const node = this.model.requireNode(nodeId);
    // Dropped or pasted on a shape inside a canvas, a picture goes INTO the
    // shape (top slot, above the text), as on a topic of the map. Only an
    // item that cannot hold one (another picture, a code block...) gets it
    // as a free picture of the canvas, just past the item.
    const owner = node.style.freeform || this.canTakePicture(nodeId) ? null : freeformOwner(sheet, nodeId);
    if (node.style.freeform || owner) {
      if (!sheet.attachments.some((a) => a.id === res.card.id)) sheet.attachments.push({ ...res.card });
      // Where the user is looking: just right of the item it was pasted on,
      // or the middle of the view when it lands on the canvas itself. The
      // canvas default (its top-left, one step per existing item) put it
      // thousands of pixels off screen on a big diagram.
      const PIC_W = 180;
      const picH = res.card.w > 0 ? Math.round((PIC_W * res.card.h) / res.card.w) : 120;
      // Under the pointer first (Ctrl+V with the mouse over the canvas): the
      // picture is centred on it.
      const under = this.pointerIn(owner ?? nodeId);
      if (under) {
        this.createFreeformItem(owner ?? nodeId, under.x - PIC_W / 2, under.y - picH / 2, "", res.card.id);
      } else if (owner) {
        const { w } = measureNode(node, this.measurer, imageResolver(sheet));
        this.createFreeformItem(owner, node.position.x + w + 24, node.position.y, "", res.card.id);
      } else {
        const cam = this.state.camera;
        const cw = node.style.width ?? 0, ch = node.style.height ?? 0;
        const inView = cam.x >= node.position.x && cam.x <= node.position.x + cw && cam.y >= node.position.y && cam.y <= node.position.y + ch;
        if (inView) this.createFreeformItem(nodeId, cam.x - PIC_W / 2, cam.y - picH / 2, "", res.card.id);
        else this.createFreeformItem(nodeId, undefined, undefined, "", res.card.id);
      }
    } else this.attachImage(nodeId, res.card, position);
  }

  /**
   * Validate, import and store one file, yielding its metadata card — the half
   * of the attach flow that is the same wherever the id ends up. The edge slots
   * and the gallery differ only in where they WRITE that id, and the import is
   * the expensive, failure-prone part worth having in one place.
   */
  private async importToCard(
    file: Blob & { name?: string },
    signal?: AbortSignal,
    /** Where the decoded levels go. Default: one write per picture. A batch
     *  import passes a batcher instead (see importFilesBatch). */
    write?: (id: string, levels: ImportedImage["levels"], meta: AssetMeta) => void,
  ): Promise<{ ok: true; card: AttachmentInfo } | { ok: false; reason: string }> {
    if (signal?.aborted) return { ok: false, reason: "Import cancelled" };
    // A cross-app drag (web browser → app) delivers the picture as a temp file
    // with an EMPTY type — only the name says what it is. Sniff it before the
    // allowlist, or every browser drag is refused as "unsupported mime".
    const mime = file.type || mimeFromName(file.name ?? "") || "";
    const v = validateImageSource(mime, file.size);
    if (!v.ok) {
      trace.ignored(
        "drop",
        v.reason.startsWith("unsupported") ? "unsupported mime" : "too large",
        { mime, bytes: file.size }
      );
      return { ok: false, reason: v.reason };
    }
    let imported: ImportedImage;
    try {
      imported = await importImageFile(file, mime, signal);
    } catch (err) {
      trace.ignored("drop", "decode failed", { error: String(err) });
      return { ok: false, reason: String(err) };
    }
    const fullMeta: AssetMeta = { ...imported.meta, id: imported.id };
    if (write) write(imported.id, imported.levels, fullMeta);
    else {
      try {
        await getAssetStore().putUnderId(imported.id, imported.levels, fullMeta);
      } catch (err) {
        trace.error("import:store", String(err));
        return { ok: false, reason: storeFailure(err) };
      }
      void ensureStoragePersistent();
    }
    return {
      ok: true,
      card: {
        id: imported.id,
        mime: imported.meta.mime,
        w: imported.meta.w,
        h: imported.meta.h,
        bytes: imported.meta.bytes,
        name: imported.meta.name,
      },
    };
  }

  /** Import a batch of image files in parallel through the worker pool, with progress + cancel. */
  private async importFilesBatch(
    files: (Blob & { name?: string })[],
  ): Promise<{ cards: AttachmentInfo[]; failed: number; reason?: string; cancelled: boolean }> {
    if (files.length === 0) return { cards: [], failed: 0, cancelled: false };
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    const est = await getStorageEstimate();
    if (est && est.usage + totalBytes > est.quota) {
      this.toast(`Low browser storage: importing ${formatBytes(totalBytes)} with ${formatBytes(Math.max(0, est.quota - est.usage))} free`);
    }
    const showProgress = files.length > 1;
    const signal = showProgress ? this.beginLongOp(`Importing 0 of ${files.length}…`, true, "import") : undefined;
    let done = 0;
    let lastProgressAt = 0;
    const assetStore = getAssetStore();
    // Many pictures: decoded levels are written in IndexedDB transactions of
    // WRITE_BATCH as they arrive, so at most one batch is held in memory —
    // never the whole import (thousands of pictures would be gigabytes).
    const WRITE_BATCH = 16;
    let pending: { id: string; levels: ImportedImage["levels"]; meta: AssetMeta }[] = [];
    const writes: Promise<void>[] = [];
    const unstored = new Map<string, string>();
    const flush = (): void => {
      if (pending.length === 0) return;
      const chunk = pending;
      pending = [];
      // A batch that cannot be written loses its own pictures, not the others.
      writes.push(assetStore.putMany!(chunk).then(() => {}, (err: unknown) => {
        trace.error("import:store", String(err));
        for (const item of chunk) unstored.set(item.id, storeFailure(err));
      }));
    };
    const write = files.length > 1 && typeof assetStore.putMany === "function"
      ? (id: string, levels: ImportedImage["levels"], meta: AssetMeta): void => {
        pending.push({ id, levels, meta });
        if (pending.length >= WRITE_BATCH) flush();
      }
      : undefined;
    try {
      const results = await Promise.all(
        files.map(async (file) => {
          const res = await this.importToCard(file, signal, write);
          done++;
          const now = typeof performance !== "undefined" ? performance.now() : 0;
          if (showProgress && !signal?.aborted && (done === files.length || now - lastProgressAt >= 100)) {
            lastProgressAt = now;
            this.setOpProgress(`Importing ${done} of ${files.length}…`, done / files.length, "import");
          }
          return res;
        }),
      );
      // Every card is returned only once its picture is stored.
      flush();
      await Promise.all(writes);
      if (writes.length > 0) void ensureStoragePersistent();
      const cards: AttachmentInfo[] = [];
      let failed = 0;
      let reason: string | undefined;
      for (const res of results) {
        const lost = res.ok ? unstored.get(res.card.id) : res.reason;
        if (res.ok && lost === undefined) cards.push(res.card);
        else {
          failed++;
          if (reason === undefined) reason = lost;
        }
      }
      return { cards, failed, reason, cancelled: signal?.aborted ?? false };
    } finally {
      if (showProgress) this.endLongOp("import");
    }
  }

  // -------------------------------------------------------------------------
  // Gallery topics (T25)
  // -------------------------------------------------------------------------

  /**
   * Every gallery edit funnels through here, and every one of them is a plain
   * `setStyle`.
   *
   * That is a decision, not laziness about op design. `setStyle` already
   * carries `prev`, so it inverts itself with no help (I7) and the whole
   * history machinery covers gallery edits the day they exist. A dedicated
   * `setGalleryItems` op would have to re-derive exactly that, and would then
   * be a second way to write `node.style` that undo has to be kept in step
   * with forever.
   *
   * An empty gallery drops the field rather than storing `{ items: [] }`: "no
   * gallery" and "a gallery of nothing" must not be two states, or
   * `galleryExtent` grows a case and every document that ever held a picture
   * carries the ghost of one.
   */
  private putGallery(nodeId: string, items: GalleryItem[], cellW?: number, cols?: number, aspect?: number): void {
    // Chart-ness is decided once, at creation, and every rewrite carries it:
    // the callers rebuild the gallery object from its knobs, and a flag they
    // do not know about would otherwise be dropped by the first edit.
    const { chart, masonry } = this.model.node(nodeId)?.style.gallery ?? {};
    const gallery = masonry ? { items: this.withRatios(items), cellW, cols, aspect, masonry }
      : items.length > 0 ? { items, cellW, cols, aspect, ...(chart ? { chart } : {}) } : undefined;
    this.setNodeStyle(nodeId, { gallery });
    // Same reason as setNodeImage: the grid changes the box, and without this
    // the pictures appear and the topic grows around them a frame later.
    this.settleLayoutNow();
  }

  /** A seamless gallery lays out from the pictures' own proportions, so every
   *  cell entering one gets them from its attachment card. */
  private withRatios(items: GalleryItem[]): GalleryItem[] {
    return items.map((it) => {
      if (it.ratio) return it;
      const card = this.sheet.attachments.find((a) => a.id === it.id);
      return card?.w && card.h ? { ...it, ratio: card.w / card.h } : it;
    });
  }

  /** A mutable copy of the node's cells, or an empty list. */
  private galleryItems(nodeId: string): GalleryItem[] {
    return (this.model.node(nodeId)?.style.gallery?.items ?? []).map((it) => ({ ...it }));
  }

  /**
   * Import files and append them as cells, captioned with their file names.
   *
   * The default caption is the feature, not a flourish: a tier list of forty
   * faces is unreadable without names, and the name is already in the file. It
   * is a starting value like any other — clearing the field in the Inspector
   * leaves that cell captionless, and when NO cell has one the grid reclaims
   * the whole caption band.
   */
  async addGalleryImageFiles(
    nodeId: string,
    files: (Blob & { name?: string })[],
    tile?: { before: number; col?: number },
  ): Promise<{ added: number; failed: number; reason?: string }> {
    if (!this.model.node(nodeId)) return { added: 0, failed: 0 };
    if (this.model.node(nodeId)?.style.gallery?.chart) return this.fillChartSlots(nodeId, files);
    const sheet = this.sheet;
    const { cards, failed, reason } = await this.importFilesBatch(files);
    if (this.sheet !== sheet || !this.model.node(nodeId)) {
      return { added: 0, failed: failed + cards.length, reason: reason ?? "Target topic is no longer open" };
    }
    const items = this.galleryItems(nodeId);
    const knownIds = new Set(this.sheet.attachments.map((a) => a.id));
    let added = 0;
    for (const card of cards) {
      // The card is shared and content-addressed: the same picture in two
      // cells (or in a slot and a cell) is one entry here and one blob.
      if (!knownIds.has(card.id)) {
        knownIds.add(card.id);
        this.sheet.attachments.push({ ...card });
      }
      items.push({ id: card.id, caption: captionFromFileName(card.name) });
      added++;
    }
    if (added > 0) {
      const g = this.model.node(nodeId)?.style.gallery;
      const all = g?.masonry && tile ? insertTiles(this.galleryItems(nodeId), items.slice(-added), tile.before, tile.col).items : items;
      this.putGallery(nodeId, all, g?.cellW, g?.cols, g?.aspect);
      trace.applied("gallery:add", { added, failed });
    }
    this.notify();
    return { added, failed, reason };
  }

  /** Retitle one cell. An empty string removes the caption. */
  setGalleryCaption(nodeId: string, index: number, caption: string): void {
    const items = this.galleryItems(nodeId);
    if (index < 0 || index >= items.length) return;
    const next = caption.trim();
    if ((items[index].caption ?? "") === next) return;
    // Rebuilt from the cell minus its caption, so a chart slot's note stays.
    const { caption: _old, ...rest } = items[index];
    items[index] = next ? { ...rest, caption: next } : rest;
    const g = this.model.node(nodeId)?.style.gallery;
    this.putGallery(nodeId, items, g?.cellW, g?.cols, g?.aspect);
    this.notify();
  }

  /**
   * Rewrite every caption in a gallery from its picture's file name — the
   * Inspector's "Use file names" (T25).
   *
   * Import writes that name into a NEW cell and then never touches it again,
   * on purpose: a caption someone typed must not be overwritten because the
   * default later changed its mind. This button IS that change of mind, made
   * explicit and reversible — it rides the same single `setStyle` every other
   * gallery edit does (I7), so one Ctrl+Z brings the old captions back
   * together rather than one at a time.
   *
   * A cell whose picture carries no stored name keeps the caption it has.
   * Blanking a caption because the document arrived without that piece of
   * metadata would be a worse answer than leaving it alone.
   */
  resetGalleryCaptions(nodeId: string): number {
    const items = this.galleryItems(nodeId);
    let changed = 0;
    for (const it of items) {
      const caption = captionFromFileName(this.sheet.attachments.find((a) => a.id === it.id)?.name);
      if (caption === undefined || caption === it.caption) continue;
      it.caption = caption;
      changed++;
    }
    if (changed === 0) return 0;
    const g = this.model.node(nodeId)?.style.gallery;
    this.putGallery(nodeId, items, g?.cellW, g?.cols, g?.aspect);
    trace.applied("gallery:reset-captions", { nodeId, changed });
    this.notify();
    return changed;
  }

  /**
   * Drop one cell. The attachment CARD stays: the picture may sit in another
   * cell or another topic, and `gcOrphans` is the collector — the same rule
   * `deleteSelectedImage` follows for the edge slots.
   */
  removeGalleryItem(nodeId: string, index: number): void {
    let items = this.galleryItems(nodeId);
    if (index < 0 || index >= items.length) return;
    const g = this.model.node(nodeId)?.style.gallery;
    if (g?.chart) {
      // A chart keeps the slot: the picture goes, the title stays — and a
      // second Delete on the now-empty slot clears the title too.
      // The slot's note stays too: it belongs to the slot, not the picture.
      const it = items[index];
      const note = it.noteId ? { noteId: it.noteId } : {};
      if (it.id) items[index] = it.caption ? { id: "", caption: it.caption, ...note } : { id: "", ...note };
      else if (it.caption) items[index] = { id: "", ...note };
      else return;
    } else if (g?.masonry) items = removeTile(items, index);
    else items.splice(index, 1);
    this.putGallery(nodeId, items, g?.cellW, g?.cols, g?.aspect);
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Chart topics (`Style.gallery.chart`)
  // -------------------------------------------------------------------------

  /**
   * Create a CHART topic under the selection (or a given parent) — the context
   * menu's "New chart topic". It is born as a CHART_COLS × CHART_ROWS board of
   * empty slots, so there is something to paste into from the first frame.
   */
  createChartTopic(parentId?: string): void {
    const parent = parentId ? this.model.node(parentId) : this.selectionNode ?? this.model.rootNode;
    if (!parent) return;
    const type: NodeType = parent.type === "central" ? "main" : "subtopic";
    const id = uid("n");
    const position = this.createNodePosition(parent);
    const items: GalleryItem[] = Array.from({ length: CHART_COLS * CHART_ROWS }, () => ({ id: "" }));
    this.execOps([makeOp<Op & { type: "createNode" }>("createNode", {
      id,
      nodeType: type,
      parentId: parent.id,
      index: parent.childrenIds.length,
      title: "Chart",
      titleRuns: [{ text: "Chart" }],
      style: { gallery: { items, cols: CHART_COLS, chart: true } },
      position,
    })]);
    this.settleLayoutNow();
    this.select(id);
    trace.applied("chart:create", { nodeId: id, parentId: parent.id });
  }

  /** Columns and rows of a chart topic, or null when the node is not one. */
  chartShape(nodeId: string): { cols: number; rows: number } | null {
    const g = this.model.node(nodeId)?.style.gallery;
    if (!g?.chart) return null;
    const cols = Math.max(1, g.cols ?? CHART_COLS);
    return { cols, rows: Math.max(1, Math.ceil(g.items.length / cols)) };
  }

  /**
   * Grow or shrink a chart by whole rows (down) and columns (to the right).
   * Slots keep their row and column: a new column is spliced onto the end of
   * EVERY row, never appended to the list, or each row's pictures would slide
   * one place along. Shrinking drops the last row / column, pictures and all —
   * one undo step brings them back, like every gallery edit (I7).
   */
  resizeChart(nodeId: string, dRows: number, dCols: number): void {
    const g = this.model.node(nodeId)?.style.gallery;
    const shape = this.chartShape(nodeId);
    if (!g || !shape) return;
    const cols = Math.max(1, Math.min(CHART_MAX_SIDE, shape.cols + dCols));
    const rows = Math.max(1, Math.min(CHART_MAX_SIDE, shape.rows + dRows));
    if (cols === shape.cols && rows === shape.rows) {
      return void trace.ignored("chart:resize", "at size limit", { cols, rows });
    }
    const items: GalleryItem[] = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const old = r < shape.rows && c < shape.cols ? g.items[r * shape.cols + c] : undefined;
        items.push(old ? { ...old } : { id: "" });
      }
    }
    // The cell selection is remapped by row and column, not by index, for the
    // same reason the slots are: index 4 of a 3-wide board is not index 4 of
    // a 4-wide one.
    const sel = this.state.gallerySel;
    if (sel && sel.nodeId === nodeId) {
      const r = Math.floor(sel.index / shape.cols);
      const c = sel.index % shape.cols;
      this.state.gallerySel = r < rows && c < cols ? { nodeId, index: r * cols + c } : null;
    }
    this.putGallery(nodeId, items, g.cellW, cols, g.aspect);
    trace.applied("chart:resize", { nodeId, cols, rows });
    this.notify();
  }

  /**
   * Attach a NOTE to slot `index` of a chart — the box menu's "Add note". A
   * note is a floating topic marked `Style.chartNote`, linked from the slot's
   * `noteId`; both are written in ONE batch, so one Ctrl+Z removes the pair.
   * Its position is not part of the op: the layout derives it from the slot
   * (I6). A slot that already has a note opens that one for editing instead.
   */
  addChartNote(chartId: string, index: number): string | null {
    const chart = this.model.node(chartId);
    const g = chart?.style.gallery;
    if (!chart || !g?.chart || index < 0 || index >= g.items.length) {
      trace.ignored("chart:note-add", "not a chart slot", { nodeId: chartId, index });
      return null;
    }
    const existing = chartSlotNote(this.sheet, chartId, index);
    if (existing) {
      this.startEdit(existing.id);
      return existing.id;
    }
    const id = uid("n");
    const items = g.items.map((it) => ({ ...it }));
    items[index] = { ...items[index], noteId: id };
    this.execOps([
      makeOp<Op & { type: "createNode" }>("createNode", {
        id,
        nodeType: "floating",
        parentId: null,
        index: 0,
        title: "Note",
        titleRuns: [{ text: "Note" }],
        style: { chartNote: { chartId }, align: "left" },
        position: { x: 0, y: 0, manual: false },
      }),
      makeOp<Op & { type: "setStyle" }>("setStyle", { id: chartId, style: { ...chart.style, gallery: { ...g, items } }, prev: chart.style }),
    ]);
    this.settleLayoutNow();
    this.startEdit(id);
    trace.applied("chart:note-add", { nodeId: chartId, index, noteId: id });
    return id;
  }

  /** Delete the note of slot `index` (box menu), leaving the slot selected. */
  removeChartNote(chartId: string, index: number): void {
    const note = chartSlotNote(this.sheet, chartId, index);
    if (!note) return void trace.ignored("chart:note-remove", "slot has no note", { nodeId: chartId, index });
    this.deleteNodes([note.id]);
    this.selectGalleryCell(chartId, index);
  }

  /**
   * Empty box `index` of a chart — the box menu's "Clear box": the picture,
   * the title and the box's note all go, in one batch, so one Ctrl+Z brings
   * the whole box back. The slot itself stays: the board keeps its shape.
   */
  clearChartBox(chartId: string, index: number): void {
    const chart = this.model.node(chartId);
    const g = chart?.style.gallery;
    if (!chart || !g?.chart || index < 0 || index >= g.items.length) return void trace.ignored("chart:clear", "not a chart box", { nodeId: chartId, index });
    const it = g.items[index];
    const note = chartSlotNote(this.sheet, chartId, index);
    if (!it.id && !it.caption && !note) return void trace.ignored("chart:clear", "box is already empty", { nodeId: chartId, index });
    const ops: Op[] = [];
    if (note) {
      // The note goes with its whole branch: subtopics hang off it.
      const subtree = this.model.subtreeIds(note.id).map((sid) => this.model.node(sid)!).filter(Boolean);
      const ids = new Set(subtree.map((n) => n.id));
      const removedRelationships = this.sheet.relationships.filter((r) => ids.has(r.fromId) || ids.has(r.toId));
      ops.push(makeOp<Op & { type: "deleteNode" }>("deleteNode", { id: note.id, parentId: null, index: 0, subtree, removedRelationships }));
    }
    const items = g.items.map((x, k) => (k === index ? { id: "" } : { ...x }));
    ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id: chartId, style: { ...chart.style, gallery: { ...g, items } }, prev: chart.style }));
    this.execOps(ops);
    this.settleLayoutNow();
    this.selectGalleryCell(chartId, index);
    trace.applied("chart:clear", { nodeId: chartId, index, note: !!note });
  }

  /**
   * Put the placeholder picture INTO slot `index` — the box menu's "Add
   * placeholder box", acting on the box that was right-clicked. The slot keeps
   * its title and its note; a picture already there is replaced, as a drop
   * onto it would. One `setStyle`, one undo.
   */
  async addChartPlaceholder(chartId: string, index: number): Promise<boolean> {
    const sheet = this.sheet;
    const res = await this.importToCard(chartPlaceholderFile());
    const g = this.model.node(chartId)?.style.gallery;
    if (this.sheet !== sheet || !g?.chart || index < 0 || index >= g.items.length) {
      trace.ignored("chart:placeholder", "target box is no longer there", { nodeId: chartId, index });
      return false;
    }
    if (!res.ok) {
      this.toast(`Could not add the placeholder: ${res.reason}`);
      return false;
    }
    if (!this.sheet.attachments.some((a) => a.id === res.card.id)) this.sheet.attachments.push({ ...res.card });
    const items = this.galleryItems(chartId);
    items[index] = { ...items[index], id: res.card.id };
    this.putGallery(chartId, items, g.cellW, g.cols, g.aspect);
    this.setSelectionTarget({ kind: "nodes", ids: [chartId], cell: { nodeId: chartId, index } });
    trace.applied("chart:placeholder", { nodeId: chartId, index });
    this.notify();
    return true;
  }

  /** Network door for web search drops; tests replace it. */
  webFetch: FetchFn | null = null;

  /**
   * Put a web search result (see webSearch.ts) where it was dropped:
   *  - a chart box: the picture and the title as caption, one undo (a note
   *    the box already has stays where it is);
   *  - a gallery: a new cell at `at`; a freeform board: an image item;
   *  - a topic: its picture, in `side`;
   *  - empty canvas: a new floating topic with picture and title.
   * Only the picture and the title travel: the user asked for no notes.
   */
  async placeWebItem(
    raw: WebItem,
    target:
      | { kind: "chart"; nodeId: string; index: number }
      | { kind: "gallery"; nodeId: string; at: number; col?: number }
      | { kind: "freeform"; nodeId: string; x: number; y: number }
      | { kind: "topic"; nodeId: string; side: ImageSlot }
      | { kind: "border"; nodeId: string; side: ImageSlot; at: number }
      | { kind: "canvas"; x: number; y: number },
  ): Promise<{ ok: boolean; reason?: string }> {
    const fetcher = this.webFetch ?? resolveFetcher();
    const sheet = this.sheet;
    const item = await resolveWebItem(raw, fetcher);
    // The small list picture is the fallback when the large one is refused.
    const fetched = (item.imageUrl ? await fetchImageAsFile(item.imageUrl, fetcher) : null)
      ?? (item.thumbUrl && item.thumbUrl !== item.imageUrl ? await fetchImageAsFile(item.thumbUrl, fetcher) : null);
    // Named after the result so every caption rule derives the title from it.
    const name = webCaption(item);
    const file = fetched ? new File([fetched], name, { type: fetched.type }) : null;
    const fail = (reason: string): { ok: false; reason: string } => {
      trace.ignored("web:place", reason, { kind: target.kind, title: item.title });
      this.toast(reason);
      return { ok: false, reason };
    };
    if (this.sheet !== sheet) return fail("The document changed before the picture arrived");
    if (target.kind === "canvas" && this.diagramPageId()) return fail("Outside the paper — drop the picture on the page");
    if (target.kind === "canvas") {
      const card = file ? await this.importToCard(file) : null;
      if (card && !card.ok) return fail(card.reason);
      if (this.sheet !== sheet) return fail("The document changed before the picture arrived");
      if (card?.ok && !this.sheet.attachments.some((a) => a.id === card.card.id)) this.sheet.attachments.push({ ...card.card });
      const id = uid("n");
      const ops: Op[] = [makeOp<Op & { type: "createNode" }>("createNode", {
        id,
        nodeType: "floating",
        parentId: null,
        index: 0,
        title: name,
        titleRuns: [{ text: name }],
        style: card?.ok ? { image: card.card.id } : {},
        position: { x: target.x, y: target.y, manual: true },
      })];
      this.execOps(ops);
      this.settleLayoutNow();
      this.select(id);
      trace.applied("web:place", { kind: "canvas", nodeId: id });
      return { ok: true };
    }
    if (!file) return fail(item.imageUrl ? "Could not load the picture" : "This result has no picture");
    if (target.kind === "gallery") {
      const res = await this.addGalleryImageFilesAt(target.nodeId, [file], target.at, target.col);
      return res.added > 0 ? { ok: true } : fail(res.reason ?? "Could not import the picture");
    }
    if (target.kind === "freeform") {
      await this.addFreeformImageFile(target.nodeId, file, target.x, target.y);
      return { ok: true };
    }
    if (target.kind === "border") {
      const res = await this.attachSideImageFiles(target.nodeId, [file], target.side, target.at);
      return res.ok ? { ok: true } : fail(res.reason ?? "Could not import the picture");
    }
    if (target.kind === "topic") {
      const res = await this.attachImageFile(target.nodeId, file, target.side);
      return res.ok ? { ok: true } : fail(res.reason ?? "Could not import the picture");
    }
    const card = await this.importToCard(file);
    if (!card.ok) return fail(card.reason);
    const chart = this.model.node(target.nodeId);
    const g = chart?.style.gallery;
    if (this.sheet !== sheet || !chart || !g?.chart || target.index < 0 || target.index >= g.items.length) {
      return fail("The chart box is no longer there");
    }
    if (!this.sheet.attachments.some((a) => a.id === card.card.id)) this.sheet.attachments.push({ ...card.card });
    const items = g.items.map((it) => ({ ...it }));
    items[target.index] = { ...items[target.index], id: card.card.id, caption: name };
    this.execOps([makeOp<Op & { type: "setStyle" }>("setStyle", { id: chart.id, style: { ...chart.style, gallery: { ...g, items } }, prev: chart.style })]);
    this.settleLayoutNow();
    this.selectGalleryCell(chart.id, target.index);
    trace.applied("web:place", { kind: "chart", nodeId: chart.id, index: target.index });
    return { ok: true };
  }

  /**
   * Import files into a chart's slots: the first goes INTO slot `at`
   * (replacing what is there — that is what pasting onto a picture means),
   * the rest into the next empty slots after it, and the board grows by rows
   * when they run out. Without `at`, filling starts at the first empty slot.
   * One `setStyle` for the whole batch, so one Ctrl+Z undoes the drop.
   */
  async fillChartSlots(
    nodeId: string,
    files: (Blob & { name?: string })[],
    at?: number,
  ): Promise<{ added: number; failed: number; reason?: string }> {
    const sheet = this.sheet;
    const { cards, failed, reason } = await this.importFilesBatch(files);
    const g = this.model.node(nodeId)?.style.gallery;
    if (this.sheet !== sheet || !g?.chart) return { added: 0, failed: failed + cards.length, reason: reason ?? "Target chart is no longer open" };
    if (cards.length === 0) {
      this.notify();
      return { added: 0, failed, reason };
    }
    const cols = Math.max(1, g.cols ?? CHART_COLS);
    const items = this.galleryItems(nodeId);
    let cursor = at !== undefined && at >= 0 && at < items.length ? at : items.findIndex((it) => !it.id);
    if (cursor < 0) cursor = items.length;
    let first = at !== undefined;
    let lastIndex = cursor;
    const knownIds = new Set(this.sheet.attachments.map((a) => a.id));
    for (const card of cards) {
      if (!knownIds.has(card.id)) {
        knownIds.add(card.id);
        this.sheet.attachments.push({ ...card });
      }
      // Past the first, skip filled slots: a multi-file drop fills holes, it
      // does not overwrite the pictures already on the board.
      if (!first) while (cursor < items.length && items[cursor].id) cursor++;
      first = false;
      while (cursor >= items.length) for (let c = 0; c < cols; c++) items.push({ id: "" });
      const prev = items[cursor];
      // A title the user already typed for the slot wins over the file name.
      const caption = prev.caption || chartCaptionFromFileName(card.name);
      items[cursor] = { id: card.id, ...(caption ? { caption } : {}), ...(prev.noteId ? { noteId: prev.noteId } : {}) };
      lastIndex = cursor;
      cursor++;
    }
    this.putGallery(nodeId, items, g.cellW, cols, g.aspect);
    this.state.gallerySel = { nodeId, index: lastIndex };
    trace.applied("chart:fill", { nodeId, added: cards.length, failed });
    this.notify();
    return { added: cards.length, failed, reason };
  }

  /**
   * A cell drag that starts or ends on a chart. Slots are fixed, so the
   * picture is LIFTED from its source (a chart slot empties, a gallery cell
   * leaves its list) and PUT into the target (a chart slot is written, a
   * gallery takes an insertion). Whatever the target slot held is put back
   * where the dragged picture came from — a swap — so nothing is ever lost
   * to a drop. Both writes are ONE batch: one Ctrl+Z undoes the move.
   */
  private moveChartCell(fromNodeId: string, fromIndex: number, toNodeId: string, toIndex: number, toCol?: number): void {
    const from = this.model.node(fromNodeId);
    const to = this.model.node(toNodeId);
    if (!from || !to) return;
    let fromItems = this.galleryItems(fromNodeId);
    const moved = fromItems[fromIndex];
    if (!moved?.id) return void trace.ignored("chart:move", "empty slot");
    const fromChart = !!from.style.gallery?.chart;
    const toChart = !!to.style.gallery?.chart;
    if (fromNodeId === toNodeId) {
      // Same board: a swap, which is exactly moveGalleryItem on a chart.
      if (toIndex !== fromIndex && toIndex >= 0 && toIndex < fromItems.length) this.moveGalleryItem(fromNodeId, fromIndex, toIndex);
      return;
    }
    let toItems = this.galleryItems(toNodeId);
    // A note travels with its box. Between two charts the boxes simply swap,
    // notes included, and each moved note is re-pointed at its new chart
    // (`Style.chartNote`) in the same batch. A plain gallery cannot hold a
    // note, so a box leaving a chart for one leaves its note on the slot.
    const card = (it: GalleryItem, noteId?: string): GalleryItem => {
      const { noteId: _drop, ...rest } = withoutTile(it);
      return noteId ? { ...rest, noteId } : rest;
    };
    const rehome: { noteId: string; chartId: string }[] = [];
    let displaced: GalleryItem | null = null;
    if (fromChart && toChart) {
      const k = Math.max(0, Math.min(toItems.length - 1, toIndex));
      const target = toItems[k];
      toItems[k] = { ...moved };
      fromItems[fromIndex] = { ...target };
      if (moved.noteId) rehome.push({ noteId: moved.noteId, chartId: toNodeId });
      if (target.noteId) rehome.push({ noteId: target.noteId, chartId: fromNodeId });
    } else {
      if (toChart) {
        const k = Math.max(0, Math.min(toItems.length - 1, toIndex));
        displaced = toItems[k].id ? card(toItems[k]) : null;
        toItems[k] = card(moved, toItems[k].noteId);
      } else if (to.style.gallery?.masonry) {
        toItems = insertTiles(toItems, [card(moved)], toIndex, toCol).items;
      } else {
        toItems.splice(Math.max(0, Math.min(toItems.length, toIndex)), 0, card(moved));
      }
      if (fromChart) fromItems[fromIndex] = card(displaced ?? { id: "" }, fromItems[fromIndex].noteId);
      else if (displaced) {
        // Swapped back into a seamless gallery, it takes the same place.
        const { col, span } = moved;
        fromItems[fromIndex] = from.style.gallery?.masonry ? { ...displaced, col, span } : displaced;
      } else if (from.style.gallery?.masonry) fromItems = removeTile(fromItems, fromIndex);
      else fromItems.splice(fromIndex, 1);
    }

    const styleFor = (items: GalleryItem[], base: Style): Style => {
      const gal = base.gallery;
      return {
        ...base,
        gallery: gal?.masonry ? { ...gal, items: this.withRatios(items) }
          : items.length > 0 ? { items, cellW: gal?.cellW, cols: gal?.cols, aspect: gal?.aspect, ...(gal?.chart ? { chart: true } : {}) } : undefined,
      };
    };
    this.execOps([
      makeOp<Op & { type: "setStyle" }>("setStyle", { id: fromNodeId, style: styleFor(fromItems, from.style), prev: from.style }),
      makeOp<Op & { type: "setStyle" }>("setStyle", { id: toNodeId, style: styleFor(toItems, to.style), prev: to.style }),
      ...rehome.flatMap(({ noteId, chartId }) => {
        const note = this.model.node(noteId);
        return note ? [makeOp<Op & { type: "setStyle" }>("setStyle", { id: noteId, style: { ...note.style, chartNote: { chartId } }, prev: note.style })] : [];
      }),
    ]);
    this.settleLayoutNow();
    trace.applied("chart:move", { from: fromNodeId, to: toNodeId, fromIndex, toIndex });
    this.notify();
  }

  /** Reorder a cell — the grid is an ordered list, and a tier list is an order. */
  moveGalleryItem(nodeId: string, from: number, to: number): void {
    const items = this.galleryItems(nodeId);
    if (from < 0 || from >= items.length) return;
    const dest = Math.max(0, Math.min(items.length - 1, to));
    if (dest === from) return;
    const g = this.model.node(nodeId)?.style.gallery;
    if (g?.chart) {
      // A chart is a board of fixed slots: moving one picture onto another
      // SWAPS them. Sliding the list would shift every slot after it.
      [items[from], items[dest]] = [items[dest], items[from]];
    } else {
      const [moved] = items.splice(from, 1);
      items.splice(dest, 0, moved);
    }
    this.putGallery(nodeId, items, g?.cellW, g?.cols, g?.aspect);
    // The ring follows the picture it is on, not the position it was at: a
    // reorder that left the selection behind would leave it marking whichever
    // cell slid into the gap.
    const sel = this.state.gallerySel;
    if (sel && sel.nodeId === nodeId && sel.index === from) this.state.gallerySel = { nodeId, index: dest };
    this.notify();
  }

  /**
   * Move a cell to a position in a gallery — the same tier or another one.
   *
   * This is the gesture the feature exists for: a tier list is built by
   * dragging a face from "Nerfed" up to "Buffed", and by shuffling the order
   * inside a row. Both are this one method, because to the document they are
   * the same edit — the target happens to be the source.
   *
   * Cross-node moves emit BOTH style writes in ONE batch, so a single Ctrl+Z
   * puts the picture back where it came from. Two separate calls would leave
   * an undo that removes it from the destination and strands it nowhere,
   * which is the trap `assignImageToNode` already documents for the slots.
   *
   * A target with no gallery yet grows one holding just this cell. Dropping a
   * face onto a plain topic to start a new tier is worth more than the
   * protection of refusing it, and it is one undo away.
   */
  moveGalleryCellTo(fromNodeId: string, fromIndex: number, toNodeId: string, toIndex: number, toCol?: number): void {
    const from = this.model.node(fromNodeId);
    const to = this.model.node(toNodeId);
    if (!from || !to) return;
    if (from.style.gallery?.chart || to.style.gallery?.chart) {
      this.moveChartCell(fromNodeId, fromIndex, toNodeId, toIndex, toCol);
      return;
    }
    let fromItems = this.galleryItems(fromNodeId);
    if (fromIndex < 0 || fromIndex >= fromItems.length) return;

    if (fromNodeId === toNodeId && from.style.gallery?.masonry) {
      // `toIndex` is the picture the drop goes before, `toCol` its column.
      if (toIndex === fromIndex) return void trace.ignored("gallery:move-tile", "dropped where it was", { nodeId: fromNodeId });
      const next = moveTile(fromItems, fromIndex, toIndex, toCol ?? 0);
      this.state.gallerySel = { nodeId: fromNodeId, index: next.index };
      this.keepInView(fromNodeId, () => this.setGalleryItems(fromNodeId, next.items));
      trace.applied("gallery:move-tile", { nodeId: fromNodeId, fromIndex, index: next.index, col: toCol ?? 0 });
      return;
    }

    if (fromNodeId === toNodeId) {
      // Same row: the insertion index counts the gaps BEFORE the removal, so
      // a move to the right shifts down by one once the cell is lifted out.
      const dest = Math.max(0, Math.min(fromItems.length, toIndex)) - (toIndex > fromIndex ? 1 : 0);
      this.moveGalleryItem(fromNodeId, fromIndex, dest);
      return;
    }

    const moved = withoutTile(fromItems[fromIndex]);
    if (from.style.gallery?.masonry) fromItems = removeTile(fromItems, fromIndex);
    else fromItems.splice(fromIndex, 1);
    let toItems = this.galleryItems(toNodeId);
    if (to.style.gallery?.masonry) toItems = insertTiles(toItems, [moved], toIndex, toCol).items;
    else toItems.splice(Math.max(0, Math.min(toItems.length, toIndex)), 0, moved);

    const fromGal = from.style.gallery;
    const toGal = to.style.gallery;
    const styleFor = (
      items: GalleryItem[],
      gal: Style["gallery"],
      base: Style,
    ): Style => ({
      ...base,
      gallery: gal?.masonry ? { ...gal, items: this.withRatios(items) } : items.length > 0 ? { items, cellW: gal?.cellW, cols: gal?.cols, aspect: gal?.aspect } : undefined,
    });

    this.execOps([
      makeOp<Op & { type: "setStyle" }>("setStyle", {
        id: fromNodeId,
        style: styleFor(fromItems, fromGal, from.style),
        prev: from.style,
      }),
      makeOp<Op & { type: "setStyle" }>("setStyle", {
        id: toNodeId,
        // The destination's own cell size and columns win: a picture moved
        // into a row takes on that row's shape, which is what "put it in this
        // tier" means. Carrying the source's would resize the tier instead.
        style: styleFor(toItems, toGal, to.style),
        prev: to.style,
      }),
    ]);
    this.settleLayoutNow();
    trace.applied("gallery:move", { from: fromNodeId, to: toNodeId, fromIndex, toIndex });
    this.notify();
  }

  /**
   * Import files straight into a gallery at a given position — the external
   * drop onto a tier row. `at` is an insertion index; past the end (or
   * omitted) appends.
   */
  async addGalleryImageFilesAt(
    nodeId: string,
    files: (Blob & { name?: string })[],
    at?: number,
    col?: number,
  ): Promise<{ added: number; failed: number; reason?: string }> {
    if (this.model.node(nodeId)?.style.gallery?.masonry) {
      return this.addGalleryImageFiles(nodeId, files, at === undefined ? undefined : { before: at, col });
    }
    // On a chart `at` is the SLOT under the cursor, not a gap between cells.
    if (this.model.node(nodeId)?.style.gallery?.chart) return this.fillChartSlots(nodeId, files, at);
    const before = this.galleryItems(nodeId).length;
    const res = await this.addGalleryImageFiles(nodeId, files);
    if (res.added > 0 && at !== undefined && at < before) {
      // addGalleryImageFiles appends; slide the new run into place as a second
      // edit rather than duplicating the import path for one index.
      for (let k = 0; k < res.added; k++) {
        this.moveGalleryItem(nodeId, before + k, Math.min(at + k, before + k));
      }
    }
    return res;
  }

  /** Cell size, column count and cell shape — the knobs that reshape the grid. */
  setGalleryLayout(nodeId: string, patch: { cellW?: number; cols?: number; aspect?: number }): void {
    const g = this.model.node(nodeId)?.style.gallery;
    if (!g) return;
    this.putGallery(
      nodeId,
      g.items.map((it) => ({ ...it })),
      "cellW" in patch ? patch.cellW : g.cellW,
      "cols" in patch ? patch.cols : g.cols,
      "aspect" in patch ? patch.aspect : g.aspect,
    );
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Seamless galleries (`Style.gallery.masonry`)
  // -------------------------------------------------------------------------

  private setGalleryItems(nodeId: string, items: GalleryItem[]): void {
    const g = this.model.node(nodeId)?.style.gallery;
    if (g) this.putGallery(nodeId, items, g.cellW, g.cols, g.aspect);
  }

  /**
   * Run an edit that changes a topic's height and move the view with it. The
   * layout re-centres a topic that grew, which would slide the picture the
   * user has just let go of out from under the pointer.
   */
  private keepInView(nodeId: string, edit: () => void): void {
    const before = this.model.node(nodeId)?.position;
    const at = before && { x: before.x, y: before.y };
    edit();
    const now = this.model.node(nodeId)?.position;
    if (!at || !now || (at.x === now.x && at.y === now.y)) return;
    const { camera } = this.state;
    this.state.camera = { ...camera, x: camera.x + now.x - at.x, y: camera.y + now.y - at.y };
    this.notify();
  }

  /** Switch a gallery between the captioned grid and the seamless columns. */
  setGalleryMasonry(nodeId: string, on: boolean): void {
    const g = this.model.node(nodeId)?.style.gallery;
    if (!g || g.chart || !!g.masonry === on) return;
    // The two modes have their own default widths, so neither keeps the other's.
    this.setNodeStyle(nodeId, { gallery: on ? { items: this.withRatios(g.items), masonry: true } : { items: g.items.map(withoutTile) } });
    this.settleLayoutNow();
    trace.applied("gallery:masonry", { nodeId, on });
  }

  /** Live resize of one picture: shown, not yet in the history. */
  setGalleryTileDraft(nodeId: string, items: GalleryItem[], index: number): void {
    const node = this.model.node(nodeId);
    const g = node?.style.gallery;
    if (!node || !g) return;
    if (this.imageResizeState?.nodeId !== nodeId) this.beginImageResize(nodeId);
    node.style = { ...node.style, gallery: { ...g, items } };
    // Reordering the list must not move the selection to another picture.
    this.state.gallerySel = { nodeId, index };
    this.notify();
  }

  /** The resize is released: one undo step. */
  commitGalleryTile(nodeId: string): void {
    this.keepInView(nodeId, () => this.commitImageResize());
  }

  /** Give a resized picture its own proportions back, uncropped. */
  resetGalleryTile(nodeId: string, index: number): void {
    const items = this.model.node(nodeId)?.style.gallery?.items;
    if (items?.[index]?.tall === undefined) return void trace.ignored("gallery:reset-tile", "already in its own shape", { nodeId, index });
    this.keepInView(nodeId, () => this.setGalleryItems(nodeId, resetTile(items, index)));
    trace.applied("gallery:reset-tile", { nodeId, index });
  }

  /**
   * Garbage-collect the unreferenced image assets (T21-A): the palette
   * command that finally calls the long-dormant collectOrphans. It shows
   * how many cards, blobs and BYTES would be recovered, then asks for
   * confirmation. On confirm: the orphan CARDS are removed in ONE undoable
   * op (they modify the document), then the blobs are deleted — which is
   * NOT undoable. The confirmation must say so: undoing after this restores
   * the cards without their bytes.
   */
  async gcOrphans(assetStore?: AssetStore): Promise<void> {
    const store = assetStore ?? getAssetStore();
    // Everything else that can reach the shared image store keeps its blobs
    // alive: the other sheets of this document, and every map in the library
    // — which is NOT in memory, so its references come from the library's
    // own record. Missing them would delete the pictures of every other map.
    const others = new Set<Sheet>();
    // The active document is read from the model only: its parked copy in the
    // library may be an older version that still references what is now
    // garbage, and would keep it alive forever.
    const activeId = this.model.doc.documentId;
    for (const sh of this.model.doc.sheets) if (sh !== this.sheet) others.add(sh);
    const parkedIds = await this.library.assetIds(activeId);
    const report = await collectOrphans(this.sheet, store, others, parkedIds);
    if (report.cards.length === 0 && report.blobs.length === 0) {
      this.toast("Nothing to collect — no orphaned images");
      return;
    }
    let bytes = 0;
    for (const id of report.blobs) bytes += await store.size(id);
    const cardsLabel = `${report.cards.length} card${report.cards.length === 1 ? "" : "s"}`;
    const blobsLabel = `${report.blobs.length} image blob${report.blobs.length === 1 ? "" : "s"}`;
    const confirmed =
      typeof window !== "undefined" && typeof window.confirm === "function"
        ? window.confirm(
            `Delete ${cardsLabel} and ${blobsLabel} (${formatBytes(bytes)})?\n\n` +
              "This operation is NOT undoable: an undo after it would restore the cards without their image bytes."
          )
        : false;
    if (!confirmed) {
      this.toast("Collection cancelled");
      return;
    }
    // 1) Cards first — a single undoable batch (the whole attachments list
    // minus the orphans, with the previous list for the inverse).
    if (report.cards.length > 0) {
      this.execOps([
        makeOp<Op & { type: "setAttachments" }>("setAttachments", {
          attachments: this.sheet.attachments.filter((a) => !report.cards.includes(a.id)),
          prev: this.sheet.attachments,
        }),
      ]);
    }
    // 2) Then the blobs — NOT undoable, and deliberately after the cards:
    // the op above is the undoable half; the byte deletion is the purge half.
    // Only while this map is open: on the desktop the store follows the open
    // map, and the same picture can be in use in the file of the next one.
    const doc = this.model.doc;
    for (const id of report.blobs) {
      if (this.model.doc !== doc) {
        this.toast("Collection stopped — another map was opened");
        return;
      }
      await store.delete(id);
    }
    // Desktop: SQLite keeps freed pages for reuse, so the file only shrinks
    // after a VACUUM — without it the bytes reported here were not recovered.
    if (store instanceof TauriAssetStore && report.blobs.length > 0 && this.model.doc === doc) {
      this.toast("Shrinking the file…"); // seconds on a big one, and the window stays usable
      try {
        await store.compact();
      } catch (e) {
        trace.error("gc:compact", String(e));
      }
    }
    this.toast(`Removed ${cardsLabel} and ${blobsLabel} (${formatBytes(bytes)})`);
  }

  // -------------------------------------------------------------------------
  // Canvas resize drag (Xmind-style handle) — ephemeral draft, single commit
  // -------------------------------------------------------------------------

  private freeformMinimumSize(id: string): { w: number; h: number } {
    const resolve = imageResolver(this.sheet);
    const bounds = freeformContentBounds(this.sheet, id, (node) => measureNode(node, this.measurer, resolve));
    // A diagram container may be as small as its title band and a little body;
    // a canvas keeps room to work in.
    // Its contents may also sit flush against its edge, as draw.io lanes do.
    const box = !!this.model.node(id)?.style.container;
    const floor = box ? { w: 40, h: FREEFORM_HEADER + 16 } : { w: 240, h: 160 };
    const margin = box ? 0 : FREEFORM_PADDING;
    return { w: Math.max(floor.w, Math.ceil(bounds.maxX + margin)), h: Math.max(floor.h, Math.ceil(bounds.maxY + margin)) };
  }

  /**
   * Canvas corner resize (all four corners, draw.io style). The right/bottom
   * edges simply move. A left/top edge moves by shifting the items (and ink)
   * the other way and moving the canvas, so its content stays put while the
   * edge follows the pointer: inside another canvas through its offset, a
   * free-positioned canvas through its position, and a canvas placed by the
   * map layout (whose edge the layout owns) through the camera. The draft is
   * rebuilt from the originals on every move; one batch commits it.
   */
  private canvasResize: {
    id: string;
    corner: "nw" | "ne" | "sw" | "se";
    style: Style;
    pos: Position;
    kids: Map<string, Style>;
    camera: { x: number; y: number; scale: number };
  } | null = null;

  beginCanvasResize(id: string, corner: "nw" | "ne" | "sw" | "se"): void {
    const node = this.model.node(id);
    if (!node?.style.freeform) return;
    const kids = new Map<string, Style>();
    for (const k of node.childrenIds) { const c = this.model.node(k); if (c) kids.set(k, c.style); }
    this.canvasResize = { id, corner, style: node.style, pos: { ...node.position }, kids, camera: { ...this.state.camera } };
  }

  private restoreCanvasResize(): void {
    const r = this.canvasResize!;
    const node = this.model.node(r.id);
    if (!node) return;
    node.style = r.style;
    node.position = { ...r.pos };
    for (const [k, s] of r.kids) { const c = this.model.node(k); if (c) c.style = s; }
    this.state.camera = { ...this.state.camera, x: r.camera.x, y: r.camera.y };
  }

  /** dx/dy: how far the pointer moved, in world units at the drag's start. */
  setCanvasResizeDraft(dx: number, dy: number): void {
    const r = this.canvasResize;
    if (!r) return;
    this.restoreCanvasResize();
    applyLayout(this.sheet, false, this.measurer);
    const node = this.model.requireNode(r.id);
    const before = { ...node.position };
    const w0 = node.style.width ?? 720, h0 = node.style.height ?? 480;
    const box = !!node.style.container;
    const margin = box ? 0 : FREEFORM_PADDING;
    const floor = box ? { w: 40, h: FREEFORM_HEADER + 16 } : { w: 240, h: 160 };
    const resolve = imageResolver(this.sheet);
    const tight = freeformContentBounds(this.sheet, r.id, (n) => measureNode(n, this.measurer, resolve), true);
    const min = this.freeformMinimumSize(r.id);
    const west = r.corner === "nw" || r.corner === "sw", north = r.corner === "nw" || r.corner === "ne";
    // How far the left/top edge moves outward (negative: inward), never
    // past the content or below the smallest canvas.
    let ex = 0, ey = 0, w = w0, h = h0;
    if (west) {
      ex = Math.max(-dx, floor.w - w0, Number.isFinite(tight.minX) ? margin - tight.minX : -Infinity);
      ex = Math.min(ex, 6000 - w0);
      w = w0 + Math.round(ex); ex = Math.round(ex);
    } else w = Math.round(Math.max(min.w, Math.min(6000, w0 + dx)));
    if (north) {
      ey = Math.max(-dy, floor.h - h0, Number.isFinite(tight.minY) ? FREEFORM_HEADER + margin - tight.minY : -Infinity);
      ey = Math.min(ey, 6000 - h0);
      h = h0 + Math.round(ey); ey = Math.round(ey);
    } else h = Math.round(Math.max(min.h, Math.min(6000, h0 + dy)));
    const style: Style = { ...node.style, width: w, height: h };
    if (ex || ey) {
      node.childrenIds.forEach((k, i) => {
        const c = this.model.node(k);
        if (!c) return;
        const at = freeformOffset(c, i);
        c.style = { ...c.style, freeformPosition: { x: at.x + ex, y: at.y + ey } };
      });
      if (node.style.ink?.length) style.ink = node.style.ink.map((s) => ({ ...s, path: s.path.map((v, i) => v + (i % 2 ? ey : ex)) }));
      if (freeformOwner(this.sheet, r.id)) {
        const at = freeformOffset(node, this.model.node(node.parentId!)?.childrenIds.indexOf(r.id) ?? 0);
        style.freeformPosition = { x: at.x - ex, y: at.y - ey };
      } else if (node.position.manual) {
        node.position = { ...node.position, x: node.position.x - ex, y: node.position.y - ey };
      }
    }
    node.style = style;
    applyLayout(this.sheet, false, this.measurer);
    if ((ex || ey) && !freeformOwner(this.sheet, r.id) && !r.pos.manual) {
      // The layout keeps this canvas's place: follow the content with the view.
      const after = node.position;
      this.state.camera = { ...this.state.camera, x: r.camera.x + (after.x + ex - before.x), y: r.camera.y + (after.y + ey - before.y) };
    }
    this.notify();
  }

  /** Release: one batch (canvas style, items, position), so one Ctrl+Z undoes it. */
  commitCanvasResize(): void {
    const r = this.canvasResize;
    this.canvasResize = null;
    if (!r) return;
    const node = this.model.node(r.id);
    if (!node) return;
    const draft = { style: node.style, pos: { ...node.position }, kids: new Map(node.childrenIds.map((k) => [k, this.model.node(k)?.style])) };
    const camera = { ...this.state.camera };
    this.canvasResize = r;
    this.restoreCanvasResize();
    this.canvasResize = null;
    const ops: Op[] = [];
    if (draft.style !== r.style) ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id: r.id, style: draft.style, prev: r.style }));
    for (const [k, s] of draft.kids) {
      const prev = r.kids.get(k);
      if (s && prev && s !== prev) ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id: k, style: s, prev }));
    }
    if (draft.pos.x !== r.pos.x || draft.pos.y !== r.pos.y) {
      if (r.pos.manual) ops.push(makeOp<Op & { type: "setPosition" }>("setPosition", { id: r.id, x: draft.pos.x, y: draft.pos.y, manual: true, prev: r.pos }));
    }
    if (ops.length === 0) { applyLayout(this.sheet, false, this.measurer); this.notify(); return; }
    this.execOps(ops);
    this.settleLayoutNow();
    this.state.camera = { ...this.state.camera, x: camera.x, y: camera.y };
    this.notifyView();
  }

  /** Escape or a lost pointer: everything back as it was, the view included. */
  cancelCanvasResize(): void {
    if (!this.canvasResize) return;
    this.restoreCanvasResize();
    this.canvasResize = null;
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  /**
   * Free transform of mind-map topics (Ctrl+drag on an edge or corner of a
   * selected topic): the same Photoshop-style scale as a canvas item's, but
   * the layout keeps placing the topics. The grabbed topic sets the scale;
   * every other selected topic that can transform takes the SAME factor from
   * its own start, so their size relations survive. Only a floating or
   * hand-placed topic keeps the edge opposite the handle still. A live
   * draft, one undo step on release.
   */
  private topicTransform: {
    corner: "nw" | "ne" | "sw" | "se" | "n" | "s" | "w" | "e";
    /** The grabbed topic first; its box turns the drag into a scale. */
    items: { id: string; style: Style; runs?: TextRun[]; w: number; h: number; pos: Position }[];
  } | null = null;

  canTopicTransform(id: string): boolean {
    const n = this.model.node(id);
    return !!n && !isDiagramPage(this.sheet, id) && isTopicFreeTransform(this.sheet, n);
  }

  beginTopicTransform(id: string, corner: "nw" | "ne" | "sw" | "se" | "n" | "s" | "w" | "e"): void {
    if (!this.canTopicTransform(id)) return;
    const ids = [id, ...this.getSnapshot().selection.filter((other) => other !== id && this.canTopicTransform(other))];
    const items = ids.map((tid) => {
      const n = this.model.requireNode(tid);
      const m = measureNode(n, this.measurer, imageResolver(this.sheet));
      const runs = n.titleRuns ? n.titleRuns.map((run) => ({ ...run })) : undefined;
      return { id: tid, style: n.style, runs, w: m.w, h: m.h, pos: { ...n.position } };
    });
    this.topicTransform = { corner, items };
  }

  setTopicTransformDraft(dx: number, dy: number, keepRatio = false): void {
    const t = this.topicTransform;
    const a = t?.items[0];
    if (!t || !a || a.w <= 0 || a.h <= 0) return;
    const west = t.corner === "nw" || t.corner === "sw" || t.corner === "w";
    const east = t.corner === "ne" || t.corner === "se" || t.corner === "e";
    const north = t.corner === "nw" || t.corner === "ne" || t.corner === "n";
    const south = t.corner === "sw" || t.corner === "se" || t.corner === "s";
    const isEdge = t.corner === "n" || t.corner === "s" || t.corner === "w" || t.corner === "e";
    const w = west || east ? Math.max(16, a.w + (west ? -dx : dx)) : a.w;
    const h = north || south ? Math.max(16, a.h + (north ? -dy : dy)) : a.h;
    let fx = w / a.w, fy = h / a.h;
    if (keepRatio && !isEdge) {
      const k = (w >= a.w || h >= a.h) ? Math.max(fx, fy) : Math.min(fx, fy);
      fx = k; fy = k;
    }
    for (const r of t.items) {
      const n = this.model.node(r.id);
      if (!n || r.w <= 0 || r.h <= 0) continue;
      const ft = freeTransformStyle(r.style, r.runs, r.w, r.h, fx, fy);
      n.style = ft.style;
      n.titleRuns = ft.runs;
      if (n.type === "floating" || r.pos.manual) {
        // Placed by hand: the edge opposite the handle stays where it was.
        const m = measureNode(n, this.measurer, imageResolver(this.sheet));
        n.position = { ...r.pos, x: Math.round(r.pos.x + (west ? r.w - m.w : 0)), y: Math.round(r.pos.y + (north ? r.h - m.h : 0)) };
      }
    }
    this.scheduleLayout(false);
    this.notify();
  }

  commitTopicTransform(): void {
    const t = this.topicTransform;
    this.topicTransform = null;
    if (!t) return;
    const ops: Op[] = [];
    for (const r of t.items) {
      const n = this.model.node(r.id);
      if (!n) continue;
      const style = n.style;
      const runs = n.titleRuns;
      const pos = n.position;
      n.style = r.style;
      n.titleRuns = r.runs;
      n.position = { ...r.pos };
      if (JSON.stringify(style) !== JSON.stringify(r.style)) ops.push(makeOp<Op & { type: "setStyle" }>("setStyle", { id: r.id, style, prev: r.style }));
      if (JSON.stringify(runs) !== JSON.stringify(r.runs)) ops.push(makeOp<Op & { type: "setTitle" }>("setTitle", { id: r.id, title: n.title, prev: n.title, titleRuns: runs, prevRuns: r.runs }));
      if ((n.type === "floating" || r.pos.manual) && (pos.x !== r.pos.x || pos.y !== r.pos.y)) {
        ops.push(makeOp<Op & { type: "setPosition" }>("setPosition", { id: r.id, x: pos.x, y: pos.y, manual: !!r.pos.manual, prev: r.pos }));
      }
    }
    if (ops.length === 0) {
      applyLayout(this.sheet, false, this.measurer);
      this.notify();
      return;
    }
    this.execOps(ops);
    this.settleLayoutNow();
  }

  cancelTopicTransform(): void {
    const t = this.topicTransform;
    this.topicTransform = null;
    if (!t) return;
    for (const r of t.items) {
      const n = this.model.node(r.id);
      if (!n) continue;
      n.style = r.style;
      n.titleRuns = r.runs;
      n.position = { ...r.pos };
    }
    applyLayout(this.sheet, false, this.measurer);
    this.notify();
  }

  /** A resize drag started on this node: capture the pre-drag style + position. */
  beginResize(nodeId: string): void {
    const node = this.model.node(nodeId);
    if (!node) return;
    this.resizeState = { nodeId, original: { ...node.style }, origPos: { ...node.position } };
  }

  /**
   * Live width during the drag: ephemeral mutation, no op, no history.
   * For a left-edge drag the right edge is the anchor: position.x follows
   * the cursor with a TRANSIENT manual flag — applyLayout skips manual
   * nodes and would otherwise snap the position back every 30ms. The flag
   * is restored to its original value by commitResize.
   */
  setResizeDraft(nodeId: string, width: number, opts?: { anchorRight?: boolean; x?: number; height?: number }): void {
    const node = this.model.node(nodeId);
    if (!node) return;
    const min = node.style.freeform ? this.freeformMinimumSize(nodeId) : { w: minTopicWidth(node.style), h: 0 };
    const w = Math.max(min.w, Math.round(Math.min(node.style.freeform ? 6000 : 640, width)));
    node.style = { ...node.style, width: w, ...(node.style.freeform && opts?.height !== undefined ? { height: Math.max(min.h, Math.round(Math.min(6000, opts.height))) } : {}) };
    if (opts?.anchorRight && typeof opts.x === "number") {
      const drag = this.resizeState;
      if (drag?.nodeId === nodeId && freeformOwner(this.sheet, nodeId) && node.parentId) {
        const parent = this.model.requireNode(node.parentId);
        const oldWidth = measureNode({ ...node, style: drag.original }, this.measurer, imageResolver(this.sheet)).w;
        let newWidth = measureNode(node, this.measurer, imageResolver(this.sheet)).w;
        const original = drag.original.freeformPosition ?? freeformOffset(node, parent.childrenIds.indexOf(nodeId));
        const canvasId = freeformOwner(this.sheet, nodeId)!;
        const canvas = this.model.requireNode(canvasId);
        const available = parent.position.x + original.x + oldWidth - canvas.position.x - FREEFORM_PADDING;
        if (newWidth > available) {
          node.style = { ...node.style, width: Math.max(minTopicWidth(node.style), Math.floor(w - (newWidth - available))) };
          newWidth = measureNode(node, this.measurer, imageResolver(this.sheet)).w;
        }
        const local = { ...original, x: original.x + oldWidth - newWidth };
        node.style = { ...node.style, freeformPosition: local };
        node.position = { ...node.position, x: parent.position.x + local.x };
      } else node.position = { ...node.position, x: opts.x, manual: true };
    }
    this.scheduleLayout(false);
    this.notify();
  }

  /** End of the drag: one batch op (setStyle + optional setPosition); undo restores it all. */
  commitResize(): void {
    const r = this.resizeState;
    this.resizeState = null;
    if (!r) return;
    const node = this.model.node(r.nodeId);
    if (!node) return;
    const w = node.style.width;
    const xChanged = node.position.x !== r.origPos.x;
    // A left-edge drag moves position.x. It persists only for floating or
    // already-manual nodes; auto-layout nodes return to the layout's slot
    // (the width is what survives there — the next applyLayout re-pins x).
    const inFreeform = !!freeformOwner(this.sheet, node.id);
    const keepX = !inFreeform && xChanged && (node.type === "floating" || r.origPos.manual);
    const ops: Op[] = [];
    if (w !== undefined && (w !== r.original.width || node.style.height !== r.original.height || node.style.freeformPosition?.x !== r.original.freeformPosition?.x)) {
      ops.push(
        makeOp<Op & { type: "setStyle" }>("setStyle", {
          id: r.nodeId,
          style: { ...node.style, width: w },
          prev: r.original,
        })
      );
    }
    if (keepX) {
      ops.push(
        makeOp<Op & { type: "setPosition" }>("setPosition", {
          id: r.nodeId,
          x: node.position.x,
          y: node.position.y,
          manual: true,
          prev: r.origPos,
        })
      );
    } else if (xChanged && !inFreeform) {
      node.position = { ...r.origPos };
    }
    if (ops.length > 0) {
      this.execOps(ops);
      if (inFreeform) this.settleLayoutNow();
    } else {
      // click without a real change — restore the pre-drag state, no op
      node.style = r.original;
      node.position = { ...r.origPos };
      this.scheduleLayout(false);
      this.notify();
    }
  }

  /** Abandon the drag (Escape, lost pointer): the exact pre-drag state, no op. */
  cancelResize(): void {
    const r = this.resizeState;
    this.resizeState = null;
    const node = r ? this.model.node(r.nodeId) : undefined;
    if (!r || !node) return;
    node.style = r.original;
    node.position = { ...r.origPos };
    this.scheduleLayout(false);
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Image resize (T14) — same draft pattern as the width drag: live width is
  // an ephemeral mutation (no op), one setStyle op commits the whole gesture.
  // -------------------------------------------------------------------------

  /** A resize drag on the image handle: capture the pre-drag style. */
  beginImageResize(nodeId: string): void {
    const node = this.model.node(nodeId);
    if (!node) return;
    this.imageResizeState = { nodeId, original: { ...node.style } };
  }

  /** Live image width during the drag/slider: ephemeral, no op, no history. */
  setImageResizeDraft(nodeId: string, width: number): void {
    const node = this.model.node(nodeId);
    if (!node) return;
    // The Inspector slider drives this without a pointerdown: open the
    // gesture here so its commit lands (it used to return early, no undo).
    if (!this.imageResizeState || this.imageResizeState.nodeId !== nodeId) this.beginImageResize(nodeId);
    const original = this.imageResizeState!.original;
    const w = Math.max(48, Math.round(width));
    let style: Style = { ...node.style, imageWidth: w };
    // A diagram shape widens to hold the bigger picture (and narrows back,
    // never below its pre-drag width) instead of clamping it at the border.
    if (isFixedShapeBox(node) && original.width) {
      const need = fixedBoxWidthFor({ ...node, style }, imageResolver(this.sheet));
      style = { ...style, width: Math.max(original.width, need) };
    }
    node.style = style;
    this.scheduleLayout(false);
    this.notify();
  }

  /** End of the gesture: one batch op; undo restores the pre-drag width. */
  commitImageResize(): void {
    const r = this.imageResizeState;
    this.imageResizeState = null;
    if (!r) return;
    const node = this.model.node(r.nodeId);
    if (!node) return;
    // Any real change counts — the picture width OR the shape width it pushed
    // (a picture landing back on its stored width can still have widened it).
    if (!sameStyle(node.style, r.original)) {
      this.execOps([
        makeOp<Op & { type: "setStyle" }>("setStyle", {
          id: r.nodeId,
          style: { ...node.style },
          prev: r.original,
        }),
      ]);
      // Siblings make room now, not 30 ms later (a visible flash).
      this.settleLayoutNow();
    } else {
      // click without a real change — restore, no op
      node.style = r.original;
      this.scheduleLayout(false);
      this.notify();
    }
  }

  /** Abandon the image resize: the pre-drag style, no op. */
  cancelImageResize(): void {
    const r = this.imageResizeState;
    this.imageResizeState = null;
    const node = r ? this.model.node(r.nodeId) : undefined;
    if (!r || !node) return;
    node.style = r.original;
    this.scheduleLayout(false);
    this.notify();
  }

  /** Remove the custom imageWidth (back to the natural display size). */
  resetImageWidth(nodeId: string): void {
    const node = this.model.node(nodeId);
    if (!node) return;
    if (node.style.imageWidth === undefined) return;
    this.execOps([
      makeOp<Op & { type: "setStyle" }>("setStyle", {
        id: nodeId,
        style: { ...node.style, imageWidth: undefined },
        prev: node.style,
      }),
    ]);
  }

  setBranchFreePosition(id: string, enabled: boolean): void {
    const node = this.model.node(id);
    if (!node || node.type !== "main") return;
    this.execOps([
      makeOp<Op & { type: "setPosition" }>("setPosition", {
        id,
        x: node.position.x,
        y: node.position.y,
        manual: enabled,
        prev: { ...node.position },
      }),
    ]);
  }

  setTask(id: string, patch: Partial<TaskInfo>): void {
    const node = this.model.node(id);
    if (!node) return;
    const current = node.task ?? { status: "not-started", priority: "none", progress: 0 };
    this.execOps([makeOp<Op & { type: "setTask" }>("setTask", { id, task: { ...current, ...patch }, prev: node.task })]);
  }

  toggleTaskComplete(id: string): void {
    const node = this.model.node(id);
    if (!node) return;
    const current = node.task ?? { status: "not-started", priority: "none", progress: 0 };
    const next: TaskInfo = { ...current, status: current.status === "completed" ? "not-started" : "completed", progress: current.status === "completed" ? 0 : 100 };
    this.execOps([makeOp<Op & { type: "setTask" }>("setTask", { id, task: next, prev: node.task })]);
  }

  duplicateTopic(): void {
    const node = this.selectionNode;
    if (!node || !node.parentId) return;
    if (node.id === this.sheet.rootNodeId) {
      this.toast("Cannot duplicate the central topic");
      return;
    }
    const parent = this.model.requireNode(node.parentId);
    const index = parent.childrenIds.indexOf(node.id) + 1;
    // A canvas item (a diagram shape) is duplicated 24 px down-right of
    // itself, not at the canvas's (24, 60) corner. A diagram shape brings the
    // Tab tree grown from it, as Copy, Cut and a drag do.
    const inCanvas = !!freeformOwner(this.sheet, node.id);
    const ops: Op[] = [];
    const remapped = new Map<string, string>();
    [node.id, ...this.diagramFollowers(node.id)].forEach((id, i) => {
      const root = this.model.requireNode(id);
      const source = this.model.subtreeIds(id).map((sid) => this.model.node(sid)!).filter(Boolean);
      const place = inCanvas ? { origin: { x: root.position.x + 24, y: root.position.y + 24 }, rootPos: root.position } : undefined;
      ops.push(...this.remapOps(source, parent.id, index + i, root.type, place));
      for (const [from, to] of this.lastRemap) remapped.set(from, to);
    });
    // The arrows between the copied shapes, in their order (the column order).
    for (const rel of this.sheet.relationships) {
      const from = remapped.get(rel.fromId), to = remapped.get(rel.toId);
      if (!from || !to) continue;
      const owner = endpointFreeformOwner(this.sheet, rel.fromId);
      // Bends are measured from the canvas: they move with the copies, unless
      // that canvas was copied too.
      const waypoints = owner && !remapped.has(owner) ? rel.waypoints?.map((p) => ({ x: p.x + 24, y: p.y + 24 })) : rel.waypoints;
      ops.push(makeOp<Op & { type: "createRelationship" }>("createRelationship", { relationship: { ...rel, id: uid("rel"), fromId: from, toId: to, ...(waypoints ? { waypoints } : {}) } }));
    }
    if (ops.length) this.execOps(ops);
  }

  /** Indented text outline (XMind-style) of the pruned selection: each selected
   *  topic is a root line, descendants follow indented, in tree order. */
  private outlineText(pruned: string[]): string {
    const lines: string[] = [];
    const emit = (id: string, depth: number): void => {
      const n = this.model.node(id);
      if (!n) return;
      lines.push("  ".repeat(depth) + runsToPlain(nodeRuns(n.title, n.titleRuns)));
      for (const cid of n.childrenIds) emit(cid, depth + 1);
    };
    const walk = (id: string): void => {
      if (pruned.includes(id)) emit(id, 0);
      const n = this.model.node(id);
      if (!n) return;
      for (const cid of n.childrenIds) walk(cid);
    };
    walk(this.sheet.rootNodeId);
    return lines.join("\n");
  }

  async copySelection(): Promise<void> {
    const ids = this.state.selection;
    // Diagram: a shape carries the Tab tree grown from it, as a topic carries
    // its branch — Cut deletes those followers, so Copy must take them too.
    const pruned = this.topmostIds([...new Set(ids.flatMap((id) => [id, ...this.diagramFollowers(id)]))]);
    let roots = pruned;
    let nodes = [...new Set(pruned.flatMap((id) => this.model.subtreeIds(id)))].map((id) => this.model.requireNode(id));
    const side = this.state.sideSel;
    const imageNode = this.state.imageSel ? this.model.node(this.state.imageSel) : side ? this.model.node(side.nodeId) : undefined;
    const sideItem = side && imageNode ? sideImages(imageNode.style)[side.index] : undefined;
    const cell = this.state.gallerySel;
    const source = imageNode ?? (cell ? this.model.node(cell.nodeId) : undefined);
    const imageId = sideItem ? sideItem.id : imageNode ? imageNode.style[slotKey(this.state.imageSlot ?? "top")] : cell ? source?.style.gallery?.items[cell.index]?.id : undefined;
    if (source && imageId) {
      const caption = cell ? source.style.gallery?.items[cell.index]?.caption ?? "" : "";
      nodes = [{ ...source, id: "clipboard-image", type: "subtopic", parentId: null, childrenIds: [], title: caption, titleRuns: [{ text: caption }], notes: "", task: null, labels: [], markers: [],
        style: { image: imageId, imageWidth: cell ? galleryExtent(source)?.cellW ?? 180 : source.style.imageWidth ?? Math.min(this.sheet.attachments.find((card) => card.id === imageId)?.w ?? 180, MAX_IMAGE_W) } }];
      roots = [nodes[0].id];
    }
    if (roots.length === 0) return trace.ignored("copy", "no topic or image selected");
    const selectedIds = new Set(nodes.map((node) => node.id));
    const assetIds = new Set(nodes.flatMap(nodeImageIds));
    const attachments = this.sheet.attachments.filter((card) => assetIds.has(card.id));
    const originId = source?.id ?? roots[0];
    const canvasId = freeformOwner(this.sheet, originId);
    const sameCanvas = canvasId && (source || roots.every((id) => freeformOwner(this.sheet, id) === canvasId));
    const canvas = sameCanvas ? this.model.requireNode(canvasId!) : undefined;
    const relationships = this.sheet.relationships.filter((rel) => selectedIds.has(rel.fromId) && selectedIds.has(rel.toId));
    const bendOrigins: Record<string, { x: number; y: number }> = {};
    for (const rel of relationships) {
      const owner = rel.waypoints?.length ? freeformOwner(this.sheet, rel.fromId) : null;
      if (!owner || selectedIds.has(owner)) continue;
      const { x, y } = this.model.requireNode(owner).position;
      bendOrigins[rel.id] = { x, y };
    }
    const data: TopicClipboard = { rootId: roots[0], rootIds: roots, nodes, relationships, attachments,
      ...(Object.keys(bendOrigins).length ? { bendOrigins } : {}),
      ...(canvas ? { canvas: { id: canvas.id, x: canvas.position.x, y: canvas.position.y } } : {}) };
    const payload = JSON.stringify({ app: "r-node", payload: data });
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const lines: string[] = [];
    const outline = (id: string, depth: number): void => {
      const node = byId.get(id); if (!node) return;
      lines.push("  ".repeat(depth) + (node.title || (nodeImageIds(node).length ? "[Image]" : "")));
      node.childrenIds.forEach((child) => outline(child, depth + 1));
    };
    roots.forEach((id) => outline(id, 0));
    const plain = lines.join("\n");
    // Retain original bytes while the source document is still open. This also
    // makes copy -> delete/GC -> paste and switching desktop files safe.
    const assetStore = getAssetStore();
    const assets = Promise.all(attachments.map(async (card) => {
      const [original, large, small] = await Promise.all([assetStore.get(card.id, "original"), assetStore.get(card.id, "large"), assetStore.get(card.id, "small")]);
      if (!original || !large || !small) return null;
      return { meta: { ...card }, levels: { original: { blob: original, w: card.w, h: card.h }, large: { blob: large, ...computeLevelDims(card.w, card.h, IMAGE_LEVEL_LONG_SIDE.large) }, small: { blob: small, ...computeLevelDims(card.w, card.h, IMAGE_LEVEL_LONG_SIDE.small) } } };
    })).then((items) => items.filter((item): item is NonNullable<typeof item> => item !== null)).catch(() => []);
    this.copiedElements = { payload, plain, assets };
    this.clipboardPasteCount = 0;
    try {
      await navigator.clipboard.write([new ClipboardItem({
        "text/html": new Blob([topicClipboardHtml(payload, plain)], { type: "text/html" }),
        "text/plain": new Blob([plain], { type: "text/plain" }),
      })]);
    } catch {
      try { await navigator.clipboard.writeText(plain); } catch { /* Session clipboard remains available. */ }
    }
    this.toast(imageId ? "Copied image" : `Copied ${nodes.length} topic${nodes.length > 1 ? "s" : ""}`);
  }

  private clipboardTarget(anchorId?: string | null): MindNode | undefined {
    if (anchorId) return this.model.node(anchorId);
    const selected = this.selectionNode ?? (this.state.imageSel ? this.model.node(this.state.imageSel) : undefined);
    if (!selected) return undefined;
    const owner = freeformOwner(this.sheet, selected.id);
    return owner ? this.model.node(owner) : selected;
  }

  /** Copy the selected branches to the clipboard as an indented text outline
   *  (XMind-style): each selected topic becomes a root line, its descendants
   *  follow indented, in tree order. */
  async copySelectionOutline(): Promise<void> {
    const ids = this.state.selection;
    const pruned = this.topmostIds(ids);
    if (pruned.length === 0) return;
    const text = this.outlineText(pruned);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      /* clipboard may be blocked */
    }
    this.toast(`Copied outline (${text.split("\n").length} lines)`);
  }

  /**
   * Copy a branch's outline plus the quiz-generation prompt, ready to paste
   * into an LLM. The result is the exact input the paste side reverses: the
   * LLM answers with a quiz payload that, pasted back on a topic, becomes its
   * `Style.quiz`. Takes a node id (not the selection): the menu item acts on
   * the topic that was right-clicked.
   */
  async copyQuizPrompt(nodeId: string): Promise<void> {
    const node = this.model.node(nodeId);
    if (!node) return;
    this.commitEdit();
    const text = quizClipText(quizTopicOutline(this.sheet,nodeId));
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      /* clipboard may be blocked; the prompt was still built */
    }
    this.toast("Copied quiz prompt");
  }

  /**
   * APPEND a quiz to a topic's strip. One `setStyle` op in one batch, so the
   * add is a single undoable step, like every other style change. Adding never
   * replaces: a topic holds one quiz per square in its menu strip.
   */
  attachQuiz(nodeId: string, seed: QuizSeed): void {
    const node = this.model.node(nodeId);
    if (!node) return;
    const quiz = makeQuizInfo(seed);
    const quizzes = [...(node.style.quizzes ?? []), quiz];
    this.execOps([
      makeOp<Op & { type: "setStyle" }>("setStyle", { id: nodeId, style: { ...node.style, quizzes }, prev: node.style }),
    ]);
    const n = seed.questions.length;
    this.toast(`Quiz added (${n} question${n > 1 ? "s" : ""})`);
  }

  /** APPEND a quiz to a group's strip — one undoable `setGroup`. */
  attachGroupQuiz(groupId: string, seed: QuizSeed): void {
    if (!this.findGroup(groupId)) return;
    const quiz = makeQuizInfo(seed);
    this.updateGroup(groupId, (g) => ({ ...g, quizzes: [...(g.quizzes ?? []), quiz] }));
    const n = seed.questions.length;
    this.toast(`Quiz added (${n} question${n > 1 ? "s" : ""})`);
  }

  private findGroup(groupId: string): Group | undefined {
    return this.sheet.boundaries.find((g) => g.id === groupId);
  }

  /**
   * When items are dropped or created inside an existing group's boundary box,
   * add them to that group (and any strictly enclosing outer group) in the same
   * undoable batch so the group box automatically expands around them.
   */
  private groupAdoptOps(items: { id: string; box: Box }[]): Op[] {
    if (this.sheet.boundaries.length === 0 || items.length === 0) return [];
    const resolve = imageResolver(this.sheet);
    const layout = layoutSheet(this.sheet, false, this.measurer);
    const placed = new Map<string, Box>();
    for (const [id, pos] of layout.positions) {
      const n = this.sheet.nodes[id];
      if (!n) continue;
      const m = measureNode(n, this.measurer, resolve);
      placed.set(id, { x: pos.x, y: pos.y, w: m.w, h: m.h });
    }
    const geo = groupBoxes(this.sheet, placed);
    if (geo.size === 0) return [];

    const matches = (box: Box, target: Box): boolean => {
      const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
      if (cx >= target.x && cx <= target.x + target.w && cy >= target.y && cy <= target.y + target.h) return true;
      const ix = Math.max(0, Math.min(box.x + box.w, target.x + target.w) - Math.max(box.x, target.x));
      const iy = Math.max(0, Math.min(box.y + box.h, target.y + target.h) - Math.max(box.y, target.y));
      const area = box.w * box.h;
      return area > 0 && (ix * iy) / area >= 0.25;
    };
    const isSuperset = (outer: Set<string>, inner: Set<string>): boolean => {
      if (outer.size <= inner.size) return false;
      for (const id of inner) if (!outer.has(id)) return false;
      return true;
    };

    const additions = new Map<string, Set<string>>();
    for (const { id, box } of items) {
      if (id === this.sheet.rootNodeId || this.model.node(id)?.style.freeform) continue;
      const hit: { id: string; covered: Set<string>; area: number }[] = [];
      for (const g of this.sheet.boundaries) {
        if (g.link) continue; // an invisible Link has no box to drop into
        const gb = geo.get(g.id);
        if (!gb || !matches(box, gb.box)) continue;
        hit.push({ id: g.id, covered: gb.covered, area: gb.box.w * gb.box.h });
      }
      if (hit.length === 0) continue;
      hit.sort((a, b) => a.area - b.area);
      const primary = hit[0];
      const targets = [primary, ...hit.slice(1).filter((h) => isSuperset(h.covered, primary.covered))];
      for (const t of targets) {
        const g = this.findGroup(t.id);
        if (!g || g.memberIds.includes(id)) continue;
        let set = additions.get(g.id);
        if (!set) { set = new Set(); additions.set(g.id, set); }
        set.add(id);
      }
    }

    const ops: Op[] = [];
    for (const [groupId, added] of additions) {
      const g = this.findGroup(groupId);
      if (!g || added.size === 0) continue;
      ops.push(makeOp<Op & { type: "setGroup" }>("setGroup", {
        id: groupId,
        group: { ...g, memberIds: [...g.memberIds, ...added] },
        prev: { ...g, memberIds: [...g.memberIds] },
      }));
    }
    return ops;
  }

  private updateGroup(groupId: string, mutate: (g: Group) => Group): void {
    const g = this.findGroup(groupId);
    if (!g) return;
    const prev: Group = { ...g, memberIds: [...g.memberIds] };
    const next = mutate(g);
    this.execOps([makeOp<Op & { type: "setGroup" }>("setGroup", { id: groupId, group: next, prev })]);
  }

  private async readClipboardText(): Promise<string | null> {
    try {
      return await navigator.clipboard.readText();
    } catch {
      return null;
    }
  }

  /**
   * Read a quiz payload from the clipboard and append it to a topic's strip —
   * what the "+" square in the topic menu does. The clipboard is only readable
   * from a user gesture, so this is the gesture; a bad payload is refused and
   * traced rather than pasted into the topic as raw JSON.
   */
  async addQuizFromClipboard(nodeId: string): Promise<void> {
    if (!this.model.node(nodeId)) return;
    const text = await this.readClipboardText();
    if (!text) return trace.ignored("quiz:add", "clipboard empty or blocked");
    if (!this.attachStudyPayload(nodeId, text)) trace.ignored("quiz:add", "clipboard holds neither a quiz nor flashcards");
  }

  /** Read a quiz or flashcard payload from the clipboard and append it to a group. */
  async addGroupQuizFromClipboard(groupId: string): Promise<void> {
    if (!this.findGroup(groupId)) return;
    const text = await this.readClipboardText();
    if (!text) return trace.ignored("quiz:add", "clipboard empty or blocked");
    if (!this.attachGroupStudyPayload(groupId, text)) trace.ignored("quiz:add", "clipboard holds neither a quiz nor flashcards");
  }

  private attachStudyText(text: string, onQuiz: (q: QuizSeed) => void, onDeck: (d: FlashcardSeed) => void): boolean {
    const quiz = parseQuiz(text);
    if (quiz) { onQuiz(quiz); return true; }
    const deck = parseFlashcards(text);
    if (deck) { onDeck(deck); return true; }
    return false;
  }

  /**
   * Attach whatever study payload `text` holds — a quiz or a flashcard deck,
   * told apart by `kind` — to a topic. Both "+" squares and Ctrl+V go through
   * here, so a payload lands in the right strip whichever one was used.
   */
  private attachStudyPayload(nodeId: string, text: string): boolean {
    return this.attachStudyText(text, (q) => this.attachQuiz(nodeId, q), (d) => this.attachFlashcards(nodeId, d));
  }

  private attachGroupStudyPayload(groupId: string, text: string): boolean {
    return this.attachStudyText(text, (q) => this.attachGroupQuiz(groupId, q), (d) => this.attachGroupFlashcards(groupId, d));
  }

  /**
   * A group's study prompt: the outline of the topics it encloses (each
   * member with its branch; a member inside another member's branch counted
   * once), plus the quiz or flashcard prompt. What a topic's menu does for
   * its branch, done for the group's content.
   */
  async copyGroupStudyPrompt(groupId: string, kind: "quiz" | "flashcards"): Promise<void> {
    const group = this.sheet.boundaries.find((g) => g.id === groupId);
    if (!group) return;
    this.commitEdit();
    // Members inside another member's branch (or Tab tree) are written once.
    const roots = studyRoots(this.sheet, group.memberIds);
    if (roots.length === 0) return;
    const text = kind === "quiz"
      ? quizClipText(studyOutline(this.sheet, roots, "quiz"))
      : flashcardsClipText(studyOutline(this.sheet, roots, "plain"));
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      /* clipboard may be blocked; the prompt was still built */
    }
    this.toast(kind === "quiz" ? `Copied quiz prompt (${roots.length} topics)` : `Copied flashcards prompt (${roots.length} topics)`);
  }

  /** Copy a branch's outline plus the flashcard-generation prompt. The
   *  outline is the plain one: cards carry no topic links. */
  async copyFlashcardsPrompt(nodeId: string): Promise<void> {
    if (!this.model.node(nodeId)) return;
    this.commitEdit();
    const text = flashcardsClipText(studyOutline(this.sheet, [nodeId], "plain"));
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      /* clipboard may be blocked; the prompt was still built */
    }
    this.toast("Copied flashcards prompt");
  }

  /** APPEND a deck to a topic's flashcard strip — one undoable `setStyle`. */
  attachFlashcards(nodeId: string, seed: FlashcardSeed): void {
    const node = this.model.node(nodeId);
    if (!node) return;
    const deck = makeFlashcardDeck(seed);
    const flashcards = [...(node.style.flashcards ?? []), deck];
    this.execOps([
      makeOp<Op & { type: "setStyle" }>("setStyle", { id: nodeId, style: { ...node.style, flashcards }, prev: node.style }),
    ]);
    const n = seed.cards.length;
    this.toast(`Flashcards added (${n} card${n > 1 ? "s" : ""})`);
  }

  /** APPEND a deck to a group's flashcard strip — one undoable `setGroup`. */
  attachGroupFlashcards(groupId: string, seed: FlashcardSeed): void {
    if (!this.findGroup(groupId)) return;
    const deck = makeFlashcardDeck(seed);
    this.updateGroup(groupId, (g) => ({ ...g, flashcards: [...(g.flashcards ?? []), deck] }));
    const n = seed.cards.length;
    this.toast(`Flashcards added (${n} card${n > 1 ? "s" : ""})`);
  }

  /**
   * Copy a branch's outline plus the expand prompt, ready to paste into an
   * LLM; its answer goes back in through `pasteAiExpand`.
   */
  async copyAiExpandPrompt(nodeId: string): Promise<void> {
    const node = this.model.node(nodeId);
    if (!node) return;
    const text = aiExpandClipText(studyOutline(this.sheet, [nodeId], "ai"));
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      /* clipboard may be blocked; the prompt was still built */
    }
    this.toast("Copied AI expand prompt");
  }

  /**
   * Merge an LLM's tree answer into the branch at `nodeId`. The AI tree's root
   * stands for that topic, so its text is ignored; each AI child is matched by
   * text against the existing children — a match recurses, a miss becomes a new
   * subtree appended after them. The AI can therefore send back the whole
   * expanded branch (the prompt asks for that) and only what is new gets added.
   * One batch of createNode ops: a single undo step.
   */
  async pasteAiExpand(nodeId: string): Promise<void> {
    const node = this.model.node(nodeId);
    if (!node) return;
    let text: string | null = null;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      /* clipboard read blocked — treat as empty */
    }
    if (!text) {
      this.toast("Clipboard is empty");
      return trace.ignored("ai:expand", "clipboard empty or blocked");
    }
    const tree = parseAiTree(text);
    if (!tree) {
      this.toast("Clipboard does not contain an AI tree");
      return trace.ignored("ai:expand", "clipboard does not hold a tree payload");
    }
    const ops: Op[] = [];
    const create = (src: AiTreeNode, parentId: string, index: number, nodeType: NodeType): void => {
      const id = uid("n");
      ops.push(makeOp<Op & { type: "createNode" }>("createNode", { id, nodeType, parentId, index, title: src.text }));
      src.children.forEach((c, i) => create(c, id, i, "subtopic"));
    };
    const merge = (target: MindNode, src: AiTreeNode): void => {
      const byKey = new Map<string, MindNode>();
      // studyChildren: on a diagram the children are the Tab tree's shapes,
      // not childrenIds (always empty there) — every child was re-created.
      for (const cid of studyChildren(this.sheet, target)) {
        const c = this.model.node(cid);
        if (c) byKey.set(topicKey(runsToPlain(nodeRuns(c.title, c.titleRuns))), c);
      }
      let index = target.childrenIds.length;
      const childType: NodeType = target.type === "central" ? "main" : "subtopic";
      for (const child of src.children) {
        const existing = byKey.get(topicKey(child.text));
        if (existing) merge(existing, child);
        else create(child, target.id, index++, childType);
      }
    };
    merge(node, tree);
    const added = ops.length;
    if (added === 0) {
      this.toast("Nothing new to add");
      return;
    }
    this.execOps(ops);
    this.toast(`Added ${added} topic${added > 1 ? "s" : ""} from AI`);
  }

  async cutSelection(): Promise<void> {
    // Read what is selected BEFORE the copy awaits: the cut must remove the
    // thing that was copied. A selected gallery cell or image is copied on
    // its own (copySelection), and its topic stays selected underneath — so
    // deleting "the selection" here would delete the whole topic.
    const s = this.state;
    const what = s.gallerySel ? "cell" : s.imageSel ? "image" : s.sideSel ? "side" : "topics";
    await this.copySelection();
    if (what === "cell") this.deleteSelectedGalleryCell();
    else if (what === "image") this.deleteSelectedImage();
    else if (what === "side") this.deleteSelectedSideImage();
    else this.deleteSelection();
  }

  /** Let the native paste event expose OS file copies; fall back when no event arrives. */
  requestPaste(): void {
    const sheet = this.sheet;
    const anchorId = this.clipboardTarget()?.id;
    const imageAnchorId = this.imagePasteTarget()?.id;
    const timer = setTimeout(() => {
      this.pendingPastes.delete(timer);
      if (this.sheet !== sheet) return trace.ignored("paste", "document changed before paste");
      void this.paste(anchorId, undefined, imageAnchorId);
    }, 150);
    this.pendingPastes.add(timer);
  }

  cancelPendingPaste(): void {
    const timer = this.pendingPastes.values().next().value;
    if (timer !== undefined) { clearTimeout(timer); this.pendingPastes.delete(timer); }
  }

  async paste(anchorId?: string | null, suppliedText?: string, imageAnchorId?: string | null): Promise<void> {
    const sheet = this.sheet;
    const destination = this.clipboardTarget(anchorId);
    // Prefer the full-fidelity HTML snapshot (or legacy text/rnode), then
    // image files and external text. Session data covers restricted browsers.
    let text: string | null = suppliedText ?? null;
    let items: ClipboardItems | null = null;
    try {
      if (suppliedText === undefined) items = await navigator.clipboard.read();
    } catch {
      /* clipboard read with MIME types blocked — fall through to readText */
    }
    trace.applied("paste:clipboard", {
      mimeItems: items?.length ?? 0,
      types: items ? items.map((i) => i.types.join("+")).join(",").slice(0, 120) : null,
    });
    // Read a sample of the HTML clipboard, if any: it tells us whether the
    // SOURCE really carried a list (<ul>/<li>) or only looked like one on
    // screen — the difference between "paste drops the list" and "the source
    // never had one".
    let htmlSample: string | null = null;
    if (items) {
      for (const item of items) {
        if (item.types.includes("text/html")) {
          try {
            const html = await item.getType("text/html").then((b) => b.text());
            htmlSample = html.slice(0, 240);
            text = topicClipboardFromHtml(html);
          } catch {
            /* html read failed — not fatal for the paste itself */
          }
          break;
        }
      }
    }
    if (items && text === null) {
      for (const item of items) {
        if (item.types.includes("text/rnode")) {
          text = await item.getType("text/rnode").then((blob) => blob.text());
          break;
        }
      }
    }
    if (items && text === null) {
      // An image on the clipboard beats text (T13-2): with a node selected, a
      // copied/screenshotted image attaches instead of inserting text.
      const imageItem = items.find((i) => i.types.some((t) => t.startsWith("image/")));
      if (imageItem) {
        const type = imageItem.types.find((t) => t.startsWith("image/"))!;
        const blob = await imageItem.getType(type);
        if (this.sheet !== sheet) return trace.ignored("paste", "document changed while reading clipboard");
        await this.pasteImageFile(new File([blob], "pasted-image", { type: blob.type || type }), imageAnchorId ?? anchorId);
        return;
      }
    }
    if (text === null) {
      try { text = await navigator.clipboard.readText(); } catch { /* Session clipboard fallback below. */ }
    }
    if (this.copiedElements && (text === this.copiedElements.plain || (text === null && items === null))) text = this.copiedElements.payload;
    if (this.sheet !== sheet) return trace.ignored("paste", "document changed while reading clipboard");
    // §4bis: this return used to be mute, and a mute return is indistinguishable
    // from a defect. A clipboard item that advertises NO mime type reaches here
    // — an image copied as a FILE does exactly that on Windows — and the trace
    // has to say so, or the next capture shows only "paste applied" next to a
    // document nothing was written to.
    if (!text) {
      return trace.ignored(
        "paste",
        items && items.length > 0 ? "clipboard items expose no usable type (a copied FILE looks like this)" : "clipboard empty",
        { mimeItems: items?.length ?? 0 },
      );
    }
    let parsed: { app?: string; payload?: TopicClipboard } | null = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    // A quiz payload appends to the selected topic's strip BEFORE the
    // map-payload check: it shares `app: "r-node"` but carries no `payload`,
    // so without this it would fall through to the plain-text branch and be
    // typed into the topic as raw JSON (and then show up in Ctrl+F).
    // parseQuiz tolerates a ```json fence, which an LLM adds often enough.
    // A flashcard deck takes the same route; `kind` decides which strip.
    // A draw.io diagram (what an AI writes when asked for one, or a copy out
    // of draw.io itself) becomes boxes and arrows in a freeform canvas.
    if (await this.pasteDrawio(text, destination ?? null)) return;
    if (parseQuiz(text) || parseFlashcards(text)) {
      if (this.state.groupSel && this.findGroup(this.state.groupSel)) {
        this.attachGroupStudyPayload(this.state.groupSel, text);
        return;
      }
      const target = this.selectionNode ?? (anchorId ? this.model.node(anchorId) : null);
      if (!target) return trace.ignored("paste:quiz", "no topic selected to attach the quiz or flashcards to");
      this.attachStudyPayload(target.id, text);
      return;
    }
    if (!parsed || parsed.app !== "r-node" || !parsed.payload) {
      // Plain text on the clipboard: XMind-style, paste it straight into the
      // selected topic instead of rejecting it as "not a map".
      const target = destination;
      if (target) {
        // A selected CODE topic swallows the clipboard as its new source
        // (T22): the block is read-only for rich text — the Lexical overlay
        // would be a second renderer over the source, which is the §3 drift
        // this feature deliberately stays out of — but pasting code into it
        // is exactly how it gets content now that it can be born empty.
        if (target.style.freeform) {
          this.createFreeformItem(target.id, undefined, undefined, text);
          return;
        }
        if (target.style.code) {
          this.setCodeSource(target.id, text);
          this.toast("Pasted code into topic");
          return;
        }
        // Diagnose the plain-text paste BEFORE the editor consumes it:
        // listMarkerLines counts lines that plainTextToRuns will turn into
        // list items — 0 here and bullets are impossible no matter the fix.
        const lines = text.split(/\r\n|\r|\n/);
        const markerLines = lines.filter((l) => /^\s*(?:[-*•–]|\d+[.)])\s+/.test(l)).length;
        trace.applied("paste:plain", {
          chars: text.length,
          lines: lines.length,
          listMarkerLines: markerLines,
          firstLine: lines[0]?.slice(0, 40) ?? "",
          html: htmlSample
            ? htmlSample.includes("<ul") || htmlSample.includes("<li")
              ? "has-list-tags"
              : "no-list-tags"
            : null,
          htmlHead: htmlSample ? htmlSample.replace(/\s+/g, " ").slice(0, 100) : null,
        });
        this.typeToEdit(text);
        this.toast("Pasted into topic");
      } else {
        this.toast("Clipboard does not contain a map");
      }
      return;
    }
    const payload = parsed.payload;
    const anchorNode = destination ?? this.model.rootNode;
    if (!Array.isArray(payload.nodes) || !payload.nodes.length || payload.nodes.some((node) =>
      !node || typeof node.id !== "string" || typeof node.title !== "string" || !node.style || !node.position ||
      !Number.isFinite(node.position.x) || !Number.isFinite(node.position.y) || !Array.isArray(node.childrenIds) || node.childrenIds.some((id) => typeof id !== "string")
    )) return trace.ignored("paste", "invalid topic payload");
    const roots = payload.rootIds ?? [payload.rootId];
    const sourceById = new Map(payload.nodes.map((node) => [node.id, node]));
    if (!Array.isArray(roots) || !roots.length || new Set(roots).size !== roots.length || sourceById.size !== payload.nodes.length || roots.some((id) => !sourceById.has(id))) return trace.ignored("paste", "invalid clipboard roots");
    if (payload.attachments && (!Array.isArray(payload.attachments) || payload.attachments.some((card) => !card || typeof card.id !== "string" || typeof card.mime !== "string" || !Number.isFinite(card.w) || !Number.isFinite(card.h)))) return trace.ignored("paste", "invalid clipboard attachments");
    if (payload.relationships && !Array.isArray(payload.relationships)) return trace.ignored("paste", "invalid clipboard relationships");
    if (text === this.copiedElements?.payload) {
      const saved = await this.copiedElements.assets;
      if (this.sheet !== sheet || !this.model.node(anchorNode.id)) return trace.ignored("paste", "destination changed");
      for (const asset of saved) {
        if (!await getAssetStore().get(asset.meta.id, "large")) await getAssetStore().putUnderId(asset.meta.id, asset.levels, asset.meta);
      }
    }
    if (this.sheet !== sheet || !this.model.node(anchorNode.id)) return trace.ignored("paste", "destination changed");
    // A copied or cut PICTURE (copySelection wraps it in a one-node payload)
    // pastes like an image file: into the selected shape or topic, or under
    // the pointer. Pasted as the node it is wrapped in, it landed next to
    // where it was copied from, whatever was selected now.
    const picture = clipboardPicture(payload);
    if (picture) {
      const target = this.imagePasteTarget(imageAnchorId);
      const card = payload.attachments?.find((c) => c.id === picture) ?? sheet.attachments.find((c) => c.id === picture);
      // Into a shape or topic that can hold it; on a canvas only when the
      // pointer is over it. Otherwise (Ctrl+V right after Ctrl+C on a free
      // picture) the node paste below drops a copy 24 px down-right.
      const canvas = target ? (target.style.freeform ? target.id : freeformOwner(sheet, target.id)) : null;
      const placeable = !!target && !target.style.gallery && (this.canTakePicture(target.id) || (!!canvas && !!this.pointerIn(canvas)));
      if (target && card && placeable) {
        this.placeImageCard(target.id, card);
        this.settleLayoutNow();
        trace.applied("paste:picture", { target: target.id, image: picture });
        this.toast("Pasted picture");
        return;
      }
    }
    const type: NodeType = anchorNode.type === "central" ? "main" : "subtopic";
    const ops: Op[] = [];
    const missing = (payload.attachments ?? []).filter((card) => !sheet.attachments.some((existing) => existing.id === card.id));
    if (missing.length) ops.push(makeOp<Op & { type: "setAttachments" }>("setAttachments", { attachments: [...sheet.attachments, ...missing], prev: sheet.attachments }));
    const rootNodes = roots.map((id) => sourceById.get(id)!);
    const minX = Math.min(...rootNodes.map((node) => node.position.x)), minY = Math.min(...rootNodes.map((node) => node.position.y));
    const sameCanvas = payload.canvas?.id === anchorNode.id;
    const shift = text === this.copiedElements?.payload ? ++this.clipboardPasteCount * 24 : 24;
    const origin = { x: anchorNode.position.x + (sameCanvas ? minX - payload.canvas!.x : 0) + shift, y: anchorNode.position.y + (sameCanvas ? minY - payload.canvas!.y : FREEFORM_HEADER) + shift };
    const remapped = new Map<string, string>();
    const pastedSource = new Set<string>();
    for (const [index, sourceRoot] of rootNodes.entries()) {
      const nodes: MindNode[] = [], seen = new Set<string>(), queue = [sourceRoot.id];
      while (queue.length) {
        const id = queue.shift()!;
        if (seen.has(id) || pastedSource.has(id)) return trace.ignored("paste", "cyclic or overlapping topic payload");
        seen.add(id);pastedSource.add(id);
        const node = sourceById.get(id);
        if (!node || !Array.isArray(node.childrenIds) || !node.style || !node.position) return trace.ignored("paste", "incomplete topic payload");
        nodes.push(node);queue.push(...node.childrenIds);
      }
      const place = anchorNode.style.freeform ? { origin: { x: origin.x + sourceRoot.position.x - minX, y: origin.y + sourceRoot.position.y - minY }, rootPos: sourceRoot.position } : undefined;
      ops.push(...this.remapOps(nodes, anchorNode.id, anchorNode.childrenIds.length + index, type, place));
      for (const [oldId, newId] of this.lastRemap) remapped.set(oldId, newId);
    }
    for (const rel of payload.relationships ?? []) {
      const from = remapped.get(rel.fromId), to = remapped.get(rel.toId);
      if (!from || !to) continue;
      const copy: Relationship = { ...rel, id: uid("rel"), fromId: from, toId: to };
      if (rel.waypoints?.length) {
        // Bends are measured from the canvas holding the source. When that
        // canvas was not copied along they need the shift the shapes got;
        // between a map and a canvas they have no meaning and are dropped.
        const was = payload.bendOrigins?.[rel.id];
        if (was && anchorNode.style.freeform) {
          const dx = was.x + origin.x - minX - anchorNode.position.x, dy = was.y + origin.y - minY - anchorNode.position.y;
          copy.waypoints = rel.waypoints.map((p) => ({ x: p.x + dx, y: p.y + dy }));
        } else if (was || (anchorNode.style.freeform && !this.ownerInPayload(rel.fromId, sourceById))) delete copy.waypoints;
      }
      ops.push(makeOp<Op & { type: "createRelationship" }>("createRelationship", { relationship: copy }));
    }
    this.execOps(ops);
    this.settleLayoutNow();
    this.selectMany(roots.map((id) => remapped.get(id)!));
    this.toast("Pasted");
  }

  /** Whether the canvas holding a clipboard node is in the clipboard too. */
  private ownerInPayload(id: string, nodes: Map<string, MindNode>): boolean {
    const seen = new Set<string>();
    for (let n = nodes.get(id); n?.parentId && !seen.has(n.id); ) {
      seen.add(n.id);
      n = nodes.get(n.parentId);
      if (n?.style.freeform) return true;
    }
    return false;
  }

  private lastRemap = new Map<string, string>();

  /**
   * Build createNode ops that clone a subtree under a new parent, remapping ids.
   *
   * `place` is what a shape template needs and a paste does not: it carries the
   * source coordinates over, translated so the template's root lands on
   * `origin`, and marks them manual so the layout leaves the geometry alone. A
   * paste omits it and the layout places the clone as usual. One remapper for
   * both — a second one would drift from this in exactly the way ids must not.
   */
  private remapOps(
    source: MindNode[],
    parentId: string,
    index: number,
    rootType: NodeType,
    place?: { origin: { x: number; y: number }; rootPos: { x: number; y: number } },
  ): Op[] {
    const placed = (n: MindNode): Position | undefined =>
      place
        ? { x: place.origin.x + (n.position.x - place.rootPos.x), y: place.origin.y + (n.position.y - place.rootPos.y), manual: true }
        : undefined;
    const canvasParent = parentId ? this.model.node(parentId) : undefined;
    const inCanvas = !!canvasParent && (canvasParent.style.freeform || freeformOwner(this.sheet, canvasParent.id));
    const localStyle = (n: MindNode, root: boolean): Style => {
      if (!inCanvas) return n.style;
      const oldParent = source.find((candidate) => candidate.id === n.parentId);
      const offset = root
        ? { x: (place?.origin.x ?? canvasParent!.position.x + 24) - canvasParent!.position.x, y: (place?.origin.y ?? canvasParent!.position.y + 60) - canvasParent!.position.y }
        : n.style.freeformPosition ?? { x: n.position.x - (oldParent?.position.x ?? 0), y: n.position.y - (oldParent?.position.y ?? 0) };
      return { ...n.style, freeformPosition: offset };
    };
    // Everything else a topic holds. Clipboard text may come from elsewhere:
    // anything not of the right type is left out.
    const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
    const carried = (n: MindNode): { notes: string; labels: string[]; markers: string[]; collapsed: boolean } => ({
      notes: typeof n.notes === "string" ? n.notes : "",
      labels: strings(n.labels),
      markers: strings(n.markers),
      collapsed: n.collapsed === true,
    });
    const idMap = new Map<string, string>();
    this.lastRemap = idMap;
    const ops: Op[] = [];
    const srcRoot = source.find((n) => !source.some((o) => o.childrenIds.includes(n.id)));
    if (!srcRoot) return [];
    const newRoot = uid("n");
    idMap.set(srcRoot.id, newRoot);
    ops.push(
      makeOp<Op & { type: "createNode" }>("createNode", {
        id: newRoot,
        nodeType: rootType,
        parentId,
        index,
        title: srcRoot.title,
        titleRuns: srcRoot.titleRuns,
        style: localStyle(srcRoot, true),
        task: srcRoot.task,
        position: placed(srcRoot),
        ...carried(srcRoot),
      })
    );
    const queue = [srcRoot];
    while (queue.length > 0) {
      const src = queue.shift()!;
      for (const cid of src.childrenIds) {
        const c = source.find((n) => n.id === cid);
        if (!c) continue;
        const newId = uid("n");
        idMap.set(cid, newId);
        ops.push(
          makeOp<Op & { type: "createNode" }>("createNode", {
            id: newId,
            nodeType: "subtopic",
            parentId: idMap.get(src.id)!,
            index: src.childrenIds.indexOf(cid),
            title: c.title,
            titleRuns: c.titleRuns,
            style: localStyle(c, false),
            task: c.task,
            position: placed(c),
            ...carried(c),
          })
        );
        queue.push(c);
      }
    }
    for (const op of ops) if (op.type === "createNode" && op.style?.quizzes) {
      op.style = { ...op.style, quizzes: op.style.quizzes.map(quiz => ({ ...quiz,
        questions: quiz.questions.map(question => ({ ...question,
          ...(question.sourceNodeIds ? { sourceNodeIds: question.sourceNodeIds.map(id => idMap.get(id) ?? id) } : {}),
        })),
      })) };
    }
    return ops;
  }

  /**
   * Drop a saved shape under `anchorId` (T23).
   *
   * The template is N native topics plus their edges, so everything downstream
   * — search, outliner, export, undo, validateSheet — works on it without
   * knowing shapes exist. ONE execOps batch, therefore one history entry:
   * a single Ctrl+Z removes the whole thing, which is the only behaviour that
   * makes sense for something inserted with one gesture.
   */
  insertShape(template: ShapeTemplate, anchorId: string, at?: { x: number; y: number }): void {
    const anchorNode = this.model.node(anchorId);
    if (!anchorNode) return trace.ignored("shape:insert", "anchor topic is gone");
    const { rootId, nodes, relationships } = template.payload;
    const srcRoot = nodes.find((n) => n.id === rootId);
    if (!srcRoot) return trace.ignored("shape:insert", "template has no root", { shape: template.id });

    const type: NodeType = anchorNode.type === "central" ? "main" : "subtopic";
    const origin = at ?? this.createNodePosition(anchorNode);
    // Freeze each topic's box at the size it is born with.
    //
    // `position` is a top-left corner, so a topic that grows extends right and
    // down and its CENTRE leaves the ring — which is what the eye reads as the
    // structure collapsing when one node of a pentagon is given a paragraph.
    // Nothing moves it: manual positions are preserved. The box changes shape
    // around a fixed corner.
    //
    // Fixing width and height makes measureTopicUncached short-circuit, so the
    // geometry the template drew survives whatever anyone types into it. The
    // price is that a long title overflows its box instead of widening it, and
    // the escape hatch already exists: clearing width/height in the Inspector
    // returns the topic to growing normally.
    const sized = nodes.map((n) => {
      if (n.style.width && n.style.height) return n;
      const e = measureNode(n, this.measurer, imageResolver(this.sheet));
      return { ...n, style: { ...n.style, width: e.w, height: e.h } };
    });
    const ops = this.remapOps(sized, anchorId, anchorNode.childrenIds.length, type, { origin, rootPos: srcRoot.position });
    if (ops.length === 0) return trace.ignored("shape:insert", "template produced no topics", { shape: template.id });

    for (const rel of relationships) {
      const from = this.lastRemap.get(rel.fromId);
      const to = this.lastRemap.get(rel.toId);
      if (!from || !to) continue;
      ops.push(
        makeOp<Op & { type: "createRelationship" }>("createRelationship", {
          relationship: { id: uid("rel"), fromId: from, toId: to, label: rel.label, connector: rel.connector, lineStyle: rel.lineStyle },
        }),
      );
    }
    this.execOps(ops);
    trace.applied("shape:insert", { shape: template.id, topics: nodes.length, edges: relationships.length });
    this.select(this.lastRemap.get(rootId)!);
    this.toast(`Inserted "${template.name}"`);
  }

  beginRelationship(fromId: string): void {
    this.state.relFrom = fromId;
    this.state.message = "Click another topic to link it — Escape to cancel";
    this.notify();
  }

  clearRelFrom(): void {
    this.state.relFrom = null;
    this.state.message = null;
    this.notify();
  }

  /**
   * Link two topics. With `opts` (an arrow dragged out of a connection
   * handle, draw.io style) a second line between the same pair is allowed —
   * A→B and B→A, or two sides of a box, are ordinary diagram content; the
   * "already exists" guard only protects the Link… command from double clicks.
   * Returns the new relationship's id.
   */
  createRelationship(fromId: string, toId: string, opts?: Omit<Relationship, "id" | "fromId" | "toId">): string | null {
    if (fromId === toId) return null;
    const exists = this.sheet.relationships.some((r) => (r.fromId === fromId && r.toId === toId) || (r.fromId === toId && r.toId === fromId));
    if (exists && !opts) {
      this.toast("Relationship already exists");
      return null;
    }
    const id = uid("rel");
    this.execOps([
      makeOp<Op & { type: "createRelationship" }>("createRelationship", {
        relationship: { ...opts, id, fromId, toId },
      }),
    ]);
    trace.applied("rel:create", { id, fromId, toId, anchored: !!(opts?.fromAnchor || opts?.toAnchor) });
    return id;
  }

  /**
   * Move one end of a relationship onto `nodeId` (possibly the same topic,
   * to another side). One op, so one undo restores the old end.
   */
  reconnectRelationship(id: string, end: "from" | "to", nodeId: string, anchor: RelAnchor | undefined): void {
    const rel = this.sheet.relationships.find((r) => r.id === id);
    if (!rel) return;
    const other = end === "from" ? rel.toId : rel.fromId;
    if (nodeId === other) return void trace.ignored("rel:reconnect", "both ends on one topic", { id, end, nodeId });
    const patch: Partial<Relationship> = end === "from" ? { fromId: nodeId, fromAnchor: anchor } : { toId: nodeId, toAnchor: anchor };
    this.setRelationship(id, patch);
    trace.applied("rel:reconnect", { id, end, nodeId, anchored: !!anchor });
  }

  // -------------------------------------------------------------------------
  // Overlay selection: relationships, groups, summaries
  // -------------------------------------------------------------------------

  selectRelationship(id: string | null): void {
    this.setSelectionTarget(id ? { kind: "relationship", id } : { kind: "none" });
    this.notify();
  }

  selectGroup(id: string | null): void {
    this.setSelectionTarget(id ? { kind: "group", id } : { kind: "none" });
    this.notify();
  }

  selectSummary(id: string | null): void {
    this.setSelectionTarget(id ? { kind: "summary", id } : { kind: "none" });
    this.notify();
  }

  setRelationship(id: string, patch: Partial<Relationship>): void {
    const rel = this.sheet.relationships.find((r) => r.id === id);
    if (!rel) return;
    this.execOps([makeOp<Op & { type: "setRelationship" }>("setRelationship", { id, relationship: { ...rel, ...patch }, prev: { ...rel } })]);
  }

  deleteSelectedRelationship(): void {
    const id = this.state.relSel;
    if (!id) return;
    const rel = this.sheet.relationships.find((r) => r.id === id);
    if (!rel) return;
    this.execOps([makeOp<Op & { type: "deleteRelationship" }>("deleteRelationship", { id, relationship: rel })]);
    this.state.relSel = null;
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Groups & summaries
  // -------------------------------------------------------------------------

  /** The selected nodes, iff they are at least two SIBLINGS (what a
   *  group/brace can span). Returns null otherwise. */
  private selectedSiblings(): MindNode[] | null {
    const ids = this.state.selection;
    if (ids.length < 2) return null;
    const nodes = ids.map((id) => this.model.node(id)).filter((n): n is MindNode => !!n);
    if (nodes.length < 2) return null;
    const parent = nodes[0].parentId;
    if (!parent || nodes.some((n) => n.parentId !== parent)) return null;
    return nodes;
  }

  createGroupFromSelection(): void {
    // A group encloses exactly the selected topics — siblings, cousins, nodes
    // from different branches; the box is the union of their boxes and not
    // of their children. One topic is a group too (a titled frame).
    const nodes = this.state.selection.map((id) => this.model.node(id)).filter((n): n is MindNode => !!n);
    if (nodes.length === 0) {
      this.toast("Select the topics to group");
      return;
    }
    const memberIds = nodes.map((n) => n.id);
    const id = uid("grp");
    // The topic selection stays: grouping and then summarizing the same
    // siblings is one workflow.
    this.execOps([makeOp<Op & { type: "createGroup" }>("createGroup", { group: { id, memberIds, label: "Group" } })]);
    this.toast("Group created");
  }

  /**
   * A link: a group of the selected topics that is not drawn on the map. It
   * shows while one of its topics is selected (or with Show links on), and
   * otherwise works as a group: title, menu, quizzes, flashcards.
   */
  createLinkFromSelection(): void {
    const nodes = this.state.selection.map((id) => this.model.node(id)).filter((n): n is MindNode => !!n);
    if (nodes.length === 0) {
      this.toast("Select the topics to link");
      return;
    }
    const id = uid("grp");
    this.execOps([makeOp<Op & { type: "createGroup" }>("createGroup", {
      group: { id, memberIds: nodes.map((n) => n.id), label: "Link", link: true, lineStyle: "dotted" },
    })]);
    this.toast("Link created: it shows when you select one of its topics");
  }

  /** Show every link on the map, or only those of the selected topics. */
  toggleShowLinks(): void {
    this.state.showLinks = !this.state.showLinks;
    // A link hidden again cannot stay a selection nobody can see.
    const g = this.state.groupSel ? this.sheet.boundaries.find((x) => x.id === this.state.groupSel) : undefined;
    if (!this.state.showLinks && g?.link && !g.memberIds.some((m) => this.state.selection.includes(m))) this.state.groupSel = null;
    this.notify();
  }

  createSummaryFromSelection(): void {
    const nodes = this.selectedSiblings();
    if (!nodes) {
      this.toast("Select at least two sibling topics to summarize");
      return;
    }
    this.execOps([makeOp<Op & { type: "createSummary" }>("createSummary", { summary: { id: uid("sum"), memberIds: nodes.map((n) => n.id), label: "Summary" } })]);
    this.toast("Summary created");
  }

  setGroup(id: string, patch: Partial<Group>): void {
    const g = this.sheet.boundaries.find((x) => x.id === id);
    if (!g) return;
    this.execOps([makeOp<Op & { type: "setGroup" }>("setGroup", { id, group: { ...g, ...patch }, prev: { ...g, memberIds: [...g.memberIds] } })]);
  }

  setSummary(id: string, patch: Partial<Summary>): void {
    const s = this.sheet.summaries.find((x) => x.id === id);
    if (!s) return;
    this.execOps([makeOp<Op & { type: "setSummary" }>("setSummary", { id, summary: { ...s, ...patch }, prev: { ...s, memberIds: [...s.memberIds] } })]);
  }

  deleteGroup(id: string): void {
    const g = this.sheet.boundaries.find((x) => x.id === id);
    if (!g) return;
    if (this.state.quizOpen && "groupId" in this.state.quizOpen && this.state.quizOpen.groupId === id) this.closeQuiz();
    if (this.state.flashcardsOpen && "groupId" in this.state.flashcardsOpen && this.state.flashcardsOpen.groupId === id) this.closeFlashcards();
    const removedRels = this.sheet.relationships.filter((r) => r.fromId === id || r.toId === id);
    this.execOps([
      ...removedRels.map((r) => makeOp<Op & { type: "deleteRelationship" }>("deleteRelationship", { id: r.id, relationship: r })),
      makeOp<Op & { type: "deleteGroup" }>("deleteGroup", { id, group: g }),
    ]);
    if (this.state.relSel && removedRels.some((r) => r.id === this.state.relSel)) this.state.relSel = null;
    this.state.groupSel = null;
    this.notify();
  }

  deleteSummary(id: string): void {
    const s = this.sheet.summaries.find((x) => x.id === id);
    if (!s) return;
    this.execOps([makeOp<Op & { type: "deleteSummary" }>("deleteSummary", { id, summary: s })]);
    this.state.summarySel = null;
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Structure / layout controls
  // -------------------------------------------------------------------------

  setStructure(patch: Partial<Sheet["structure"]>): void {
    const cur = this.sheet.structure;
    // Changing the structure is an explicit global reflow: manual overrides
    // are cleared so the new structure does not fight old ones — as OPS, in
    // the same batch, so one Ctrl+Z brings back the structure AND every hand
    // placement. The flags used to be cleared by the layout itself, outside
    // the history, and on a 30 ms debounce any later reflow could cancel.
    this.execOps([
      makeOp<Op & { type: "setStructure" }>("setStructure", { config: { ...cur, ...patch }, prev: cur }),
      ...this.clearManualOps(),
    ]);
    this.relayoutNow();
  }

  autoLayoutAll(): void {
    const ops = this.clearManualOps();
    if (ops.length > 0) this.execOps(ops);
    this.relayoutNow();
    this.toast("Layout recalculated");
  }

  /** setPosition ops releasing every hand-placed node (undoable). */
  private clearManualOps(): Op[] {
    const ops: Op[] = [];
    for (const n of Object.values(this.sheet.nodes)) {
      const p = n.position;
      if (!p.manual && p.offsetX === undefined && p.offsetY === undefined) continue;
      ops.push(makeOp<Op & { type: "setPosition" }>("setPosition", { id: n.id, x: p.x, y: p.y, manual: false, prev: { ...p } }));
    }
    return ops;
  }

  /** A forced global layout, now — never left to a debounce that a later
   *  ordinary reflow would replace. */
  private relayoutNow(): void {
    if (this.layoutTimer) {
      clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    this.applyLayoutTraced(true, true);
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Camera
  // -------------------------------------------------------------------------

  zoomAt(sx: number, sy: number, factor: number, vw: number, vh: number): void {
    this.state.camera = zoomAt(this.state.camera, vw, vh, sx, sy, factor);
    this.notifyView();
  }

  panBy(dx: number, dy: number): void {
    this.state.camera = panBy(this.state.camera, dx, dy);
    this.notifyView();
  }

  fitView(vw: number, vh: number): void {
    this.state.camera = fitBounds(this.state.camera, vw, vh, this.mapBounds());
    this.state.camera = { ...this.state.camera, scale: Math.max(this.state.camera.scale, 0.4) };
    this.notify();
  }

  /**
   * Start the view on the root node: the camera is centered on the root's
   * center and zoomed so the whole map fits, but never so far out that the
   * root becomes a dot (floor matches fitView's 0.4). Called when the app
   * boots, when a document is opened/imported, and when a new one is created
   * — the root is where the user expects to begin, not wherever the previous
   * document left the camera.
   */
  private focusRoot(): void {
    const root = this.model.rootNode;
    const m = measureNode(root, this.measurer, imageResolver(this.sheet));
    const fit = fitBounds(this.state.camera, viewSize.w, viewSize.h, this.mapBounds());
    this.state.camera = centerOn(
      this.state.camera,
      root.position.x + m.w / 2,
      root.position.y + m.h / 2,
      Math.max(fit.scale, 0.4)
    );
  }

  centerOnNode(id: string): void {
    const node = this.model.node(id);
    if (!node) return;
    const m = measureNode(node, this.measurer, imageResolver(this.sheet));
    this.state.camera = centerOn(this.state.camera, node.position.x + m.w / 2, node.position.y + m.h / 2);
    if (this.centerOffset.dx || this.centerOffset.dy) {
      this.state.camera = panBy(this.state.camera, this.centerOffset.dx, this.centerOffset.dy);
    }
    this.notify();
  }

  /** Screen-px shift applied when a node is centred, so it lands beside a
   *  floating window (the quiz) instead of under it. 0,0 = true centre. */
  private centerOffset = { dx: 0, dy: 0 };

  setCenterOffset(dx: number, dy: number): void {
    this.centerOffset = { dx, dy };
  }

  zoomStep(factor: number, vw: number, vh: number): void {
    this.zoomAt(vw / 2, vh / 2, factor, vw, vh);
  }

  private mapBounds(): { minX: number; minY: number; maxX: number; maxY: number } {
    const res = layoutSheet(this.sheet, false, this.measurer);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [id, p] of res.positions) {
      const n = this.model.node(id);
      if (!n) continue;
       const m = measureNode(n, this.measurer, imageResolver(this.sheet));
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x + m.w > maxX) maxX = p.x + m.w;
      if (p.y + m.h > maxY) maxY = p.y + m.h;
    }
    if (!isFinite(minX)) return { minX: -200, minY: -200, maxX: 200, maxY: 200 };
    return { minX, minY, maxX, maxY };
  }

  // -------------------------------------------------------------------------
  // Keyboard navigation
  // -------------------------------------------------------------------------

  navigate(dir: NavDir): void {
    const node = this.selectionNode ?? this.model.rootNode;
    const sheet = this.sheet;
    const rootId = sheet.rootNodeId;

    // build a center X map from layout positions + manual positions
    const layout = layoutSheet(this.sheet, false, this.measurer);
    const centerX = (id: string): number => {
      const n = this.model.node(id);
      if (!n) return 0;
      const measured = measureNode(n, this.measurer, imageResolver(this.sheet));
      const p = layout.positions.get(id);
      if (p) return p.x + measured.w / 2;
      return n.position.x + measured.w / 2;
    };

    if (dir === "left" || dir === "right") {
      if (node.type === "central") {
        const kids = node.childrenIds.map((id) => this.model.node(id)).filter((k): k is any => !!k);
        const rootCx = centerX(rootId);
        const rightKids = kids.filter((k) => centerX(k.id) >= rootCx);
        const leftKids = kids.filter((k) => centerX(k.id) < rootCx);
        if (dir === "right" && rightKids.length) this.select(rightKids[0].id, { center: true });
        if (dir === "left" && leftKids.length) this.select(leftKids[0].id, { center: true });
        return;
      }

      const branchRootId = this.model.branchRootId(node.id);
      const rootCx = centerX(rootId);
      const branchCx = centerX(branchRootId);
      const isLeftWing = branchCx < rootCx;

      if (dir === "right") {
        if (isLeftWing) {
          if (node.parentId) this.select(node.parentId, { center: true });
        } else {
          if (node.childrenIds.length && !node.collapsed) this.select(node.childrenIds[0], { center: true });
        }
        return;
      }

      if (dir === "left") {
        if (isLeftWing) {
          if (node.childrenIds.length && !node.collapsed) this.select(node.childrenIds[0], { center: true });
        } else {
          if (node.parentId) this.select(node.parentId, { center: true });
        }
        return;
      }
    }

    if (dir === "up") {
      if (!node.parentId) return;
      const parent = this.model.requireNode(node.parentId);
      const idx = parent.childrenIds.indexOf(node.id);
      if (idx > 0) this.select(parent.childrenIds[idx - 1], { center: true });
      else this.select(parent.id, { center: true });
      return;
    }

    // down
    if (!node.parentId) return;
    const parent = this.model.requireNode(node.parentId);
    const idx = parent.childrenIds.indexOf(node.id);
    if (idx >= 0 && idx < parent.childrenIds.length - 1) this.select(parent.childrenIds[idx + 1], { center: true });
    else if (node.parentId !== rootId) this.select(parent.id, { center: true });
  }

  // -------------------------------------------------------------------------
  // Search
  // -------------------------------------------------------------------------

  /**
   * Every node id in a deterministic order, INCLUDING those hidden inside a
   * collapsed ancestor and detached (floating) topics. `visibleIds` would miss
   * both, which is exactly what a "find in map" must not do: a match stays
   * findable while its branch is collapsed, and jumping to it expands the
   * branch (see `revealNode`).
   */
  private searchableNodeIds(): string[] {
    const sheet = this.sheet;
    const out: string[] = [];
    const seen = new Set<string>();
    const visit = (id: string): void => {
      if (seen.has(id)) return;
      seen.add(id);
      out.push(id);
      const n = this.model.node(id);
      if (!n) return;
      for (const c of n.childrenIds) visit(c);
    };
    visit(sheet.rootNodeId);
    // Floating topics (parentId null, not the root) are reachable from nowhere.
    for (const id of Object.keys(sheet.nodes)) if (!seen.has(id)) out.push(id);
    return out;
  }

  /**
   * Open the branch a hidden match lives in, so selecting it actually shows it.
   * Expands only COLLAPSED ancestors, as one op batch: a jump that expands
   * nothing emits no op and no history entry, so navigating between visible
   * matches never pollutes undo.
   */
  private revealNode(id: string): void {
    const ops: Op[] = [];
    let cur = this.model.node(id)?.parentId ?? null;
    while (cur) {
      const n = this.model.node(cur);
      if (n?.collapsed) {
        ops.push(makeOp<Op & { type: "setCollapsed" }>("setCollapsed", { id: cur, collapsed: false, prev: true }));
      }
      cur = n?.parentId ?? null;
    }
    if (ops.length) this.execOps(ops);
  }

  /** Ids whose title or notes contain `q` (case-insensitive) — the same test
   *  the search bar runs, without touching the search state. */
  searchMatches(q: string): string[] {
    const query = q.trim().toLowerCase();
    if (!query) return [];
    return this.searchableNodeIds().filter((id) => {
      const n = this.model.node(id);
      return !!n && (n.title.toLowerCase().includes(query) || n.notes.toLowerCase().includes(query));
    });
  }

  /**
   * Open the search bar on the best of some candidate queries, given as tiers
   * from most to least preferred: the first tier with any match wins, and
   * within it the candidate with the fewest matches (the most specific), the
   * earlier one on a tie. With nothing matching, the first candidate is typed
   * in anyway so the user can edit it. Plain search — the quiz's "Find in map"
   * uses it; returns the query it chose.
   */
  searchBest(tiers: string[][]): string {
    let best: string | null = null;
    for (const tier of tiers) {
      let bestCount = Infinity;
      for (const c of tier) {
        const n = this.searchMatches(c).length;
        if (n > 0 && n < bestCount) { best = c; bestCount = n; }
      }
      if (best !== null) break;
    }
    best ??= tiers.find((t) => t.length > 0)?.[0] ?? "";
    this.state.searchOpen = true;
    this.setSearch(best);
    if (typeof window !== "undefined") window.dispatchEvent(new Event("r-node:focus-map-search"));
    return best;
  }

  setSearch(q: string): void {
    this.state.search = q;
    const results = this.searchMatches(q);
    this.state.searchResults = results;
    this.state.searchIndex = 0;
    this.notify();
    if (results.length > 0) this.jumpToSearch(0);
  }

  jumpToSearch(offset: number): void {
    const results = this.state.searchResults;
    if (results.length === 0) return;
    const next = (this.state.searchIndex + offset + results.length) % results.length;
    this.state.searchIndex = next;
    const id = results[next];
    this.revealNode(id);
    this.select(id, { center: true });
    this.notify();
  }

  openSearch(): void {
    this.state.searchOpen = true;
    this.notify();
  }

  closeSearch(): void {
    this.state.searchOpen = false;
    this.state.search = "";
    this.state.searchResults = [];
    this.state.searchIndex = 0;
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Quiz (opens a floating, non-modal window; the quiz itself is never drawn)
  // -------------------------------------------------------------------------

  openQuiz(nodeId: string, quizId: string): void {
    const node = this.model.node(nodeId);
    if (!node?.style.quizzes?.some((q) => q.id === quizId)) return;
    this.state.quizOpen = { nodeId, quizId };
    trace.mark("ui", "ui:modal", { open: true, quiz: quizId });
    this.notify();
  }

  openGroupQuiz(groupId: string, quizId: string): void {
    const group = this.findGroup(groupId);
    if (!group?.quizzes?.some((q) => q.id === quizId)) return;
    this.state.quizOpen = { groupId, quizId };
    trace.mark("ui", "ui:modal", { open: true, quiz: quizId, group: groupId });
    this.notify();
  }

  /** Open the "Diagram from AI" window for a canvas or topic. */
  openAiDiagram(nodeId: string): void {
    if (!this.model.node(nodeId)) return;
    this.state.aiDiagramOpen = { nodeId };
    trace.mark("ui", "ui:modal", { open: true, aiDiagram: nodeId });
    this.notify();
  }

  closeAiDiagram(): void {
    if (this.state.aiDiagramOpen === null) return;
    this.state.aiDiagramOpen = null;
    trace.mark("ui", "ui:modal", { open: false });
    this.notify();
  }

  /** Put the diagram prompt (with the user's material) on the clipboard. */
  async copyDiagramPrompt(material: string): Promise<boolean> {
    const text = diagramPrompt(material);
    try {
      await navigator.clipboard.writeText(text);
      this.toast("Copied the diagram prompt: paste it into any AI chat");
      return true;
    } catch {
      this.toast("The clipboard is blocked: select the prompt and copy it by hand");
      return false;
    }
  }

  /**
   * Import an AI's answer (or any draw.io XML) given as text: into the canvas,
   * or a new canvas under the topic. False when the text holds no diagram.
   */
  async importDiagramText(text: string, nodeId: string): Promise<boolean> {
    const target = this.model.node(nodeId) ?? null;
    if (!looksLikeDrawio(text)) {
      this.toast("No draw.io diagram found in that text: it needs an <mxGraphModel> block");
      return false;
    }
    return (await this.drawioInto(text, target)) === "done";
  }

  closeQuiz(): void {
    if (this.state.quizOpen === null) return;
    this.state.quizOpen = null;
    trace.mark("ui", "ui:modal", { open: false });
    this.notify();
  }

  /** Delete one quiz from a topic's strip — the "×" beside its square. One
   *  `setStyle` op, so undo brings it back with its score. */
  removeQuiz(nodeId: string, quizId: string): void {
    const node = this.model.node(nodeId);
    const quizzes = node?.style.quizzes;
    if (!node || !quizzes?.some((q) => q.id === quizId)) return;
    if (this.state.quizOpen?.quizId === quizId) this.closeQuiz();
    const rest = quizzes.filter((q) => q.id !== quizId);
    const style: Style = { ...node.style, quizzes: rest };
    if (rest.length === 0) delete style.quizzes;
    this.execOps([makeOp<Op & { type: "setStyle" }>("setStyle", { id: nodeId, style, prev: node.style })]);
    this.toast("Quiz deleted");
  }

  /** Delete one quiz from a group's strip — undo brings it back with its score. */
  removeGroupQuiz(groupId: string, quizId: string): void {
    const group = this.findGroup(groupId);
    const quizzes = group?.quizzes;
    if (!group || !quizzes?.some((q) => q.id === quizId)) return;
    if (this.state.quizOpen?.quizId === quizId) this.closeQuiz();
    const rest = quizzes.filter((q) => q.id !== quizId);
    this.updateGroup(groupId, (g) => {
      const next: Group = { ...g, quizzes: rest };
      if (rest.length === 0) delete next.quizzes;
      return next;
    });
    this.toast("Quiz deleted");
  }

  /**
   * Record one finished run with its selected answer indices. A numeric score
   * remains accepted for legacy callers. Written through a `setStyle`
   * op so the result lives in the document (it survives a reload and an export)
   * and one Ctrl+Z undoes the run like any other edit.
   */
  submitQuizScore(nodeId: string, quizId: string, answers: number | readonly number[]): void {
    const node = this.model.node(nodeId);
    const nextQuizzes = scoredQuizzes(node?.style.quizzes, quizId, answers);
    if (!node || !nextQuizzes) return;
    this.execOps([
      makeOp<Op & { type: "setStyle" }>("setStyle", {
        id: nodeId,
        style: { ...node.style, quizzes: nextQuizzes },
        prev: node.style,
      }),
    ]);
    this.notify();
  }

  submitGroupQuizScore(groupId: string, quizId: string, answers: number | readonly number[]): void {
    const group = this.findGroup(groupId);
    const nextQuizzes = scoredQuizzes(group?.quizzes, quizId, answers);
    if (!group || !nextQuizzes) return;
    this.updateGroup(groupId, (g) => ({ ...g, quizzes: nextQuizzes }));
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Flashcards (a modal window, like the quiz)
  // -------------------------------------------------------------------------

  openFlashcards(nodeId: string, deckId: string): void {
    const node = this.model.node(nodeId);
    if (!node?.style.flashcards?.some((d) => d.id === deckId)) return;
    this.state.flashcardsOpen = { nodeId, deckId };
    trace.mark("ui", "ui:modal", { open: true, flashcards: deckId });
    this.notify();
  }

  openGroupFlashcards(groupId: string, deckId: string): void {
    const group = this.findGroup(groupId);
    if (!group?.flashcards?.some((d) => d.id === deckId)) return;
    this.state.flashcardsOpen = { groupId, deckId };
    trace.mark("ui", "ui:modal", { open: true, flashcards: deckId, group: groupId });
    this.notify();
  }

  closeFlashcards(): void {
    if (this.state.flashcardsOpen === null) return;
    this.state.flashcardsOpen = null;
    trace.mark("ui", "ui:modal", { open: false });
    this.notify();
  }

  /** Delete one deck — the "×" on its square. Undo brings it back with its
   *  ratings. */
  removeFlashcards(nodeId: string, deckId: string): void {
    const node = this.model.node(nodeId);
    const decks = node?.style.flashcards;
    if (!node || !decks?.some((d) => d.id === deckId)) return;
    if (this.state.flashcardsOpen?.deckId === deckId) this.closeFlashcards();
    const rest = decks.filter((d) => d.id !== deckId);
    const style: Style = { ...node.style, flashcards: rest };
    if (rest.length === 0) delete style.flashcards;
    this.execOps([makeOp<Op & { type: "setStyle" }>("setStyle", { id: nodeId, style, prev: node.style })]);
    this.toast("Flashcards deleted");
  }

  /** Delete one deck from a group's strip — undo brings it back with its ratings. */
  removeGroupFlashcards(groupId: string, deckId: string): void {
    const group = this.findGroup(groupId);
    const decks = group?.flashcards;
    if (!group || !decks?.some((d) => d.id === deckId)) return;
    if (this.state.flashcardsOpen?.deckId === deckId) this.closeFlashcards();
    const rest = decks.filter((d) => d.id !== deckId);
    this.updateGroup(groupId, (g) => {
      const next: Group = { ...g, flashcards: rest };
      if (rest.length === 0) delete next.flashcards;
      return next;
    });
    this.toast("Flashcards deleted");
  }

  /** Rate one card. Written at once, so a run closed halfway keeps what was
   *  rated; each rating is one undo step. */
  rateFlashcard(nodeId: string, deckId: string, cardIndex: number, rating: FlashcardRating): void {
    const node = this.model.node(nodeId);
    const flashcards = ratedDecks(node?.style.flashcards, deckId, cardIndex, rating);
    if (!node || !flashcards) return;
    this.execOps([
      makeOp<Op & { type: "setStyle" }>("setStyle", { id: nodeId, style: { ...node.style, flashcards }, prev: node.style }),
    ]);
  }

  rateGroupFlashcard(groupId: string, deckId: string, cardIndex: number, rating: FlashcardRating): void {
    const group = this.findGroup(groupId);
    const flashcards = ratedDecks(group?.flashcards, deckId, cardIndex, rating);
    if (!group || !flashcards) return;
    this.updateGroup(groupId, (g) => ({ ...g, flashcards }));
  }

  setQuizMistakesVisible(nodeId: string, visible: boolean): void {
    const node = this.model.node(nodeId);
    if (!node || !!node.style.showQuizMistakes === visible) return;
    const style: Style = { ...node.style, showQuizMistakes: visible };
    if (!visible) delete style.showQuizMistakes;
    this.execOps([makeOp<Op & { type: "setStyle" }>("setStyle", { id: nodeId, style, prev: node.style })]);
  }

  setGroupQuizMistakesVisible(groupId: string, visible: boolean): void {
    const group = this.findGroup(groupId);
    if (!group || !!group.showQuizMistakes === visible) return;
    this.updateGroup(groupId, (g) => {
      const next: Group = { ...g, showQuizMistakes: visible };
      if (!visible) delete next.showQuizMistakes;
      return next;
    });
  }

  // -------------------------------------------------------------------------
  // Theme & UI toggles
  // -------------------------------------------------------------------------

  /**
   * The theme is a document setting, not app chrome: it lives in
   * `doc.settings.theme`, so a map opens looking the way it was saved and the
   * PDF/HTML exports can use the same palette. Not an op: the eye is not
   * content, and undo must keep meaning "undo my edit".
   */
  setTheme(theme: ThemeName): void {
    const doc = this.model.doc;
    if (asThemeName(doc.settings?.theme) === theme) return;
    doc.settings.theme = theme;
    doc.settings.background = undefined;
    doc.themeId = `r-node-${theme}`;
    doc.updatedAt = nowIso();
    this.markDirty(doc.documentId);
    this.notify();
  }

  setBackgroundColor(color: string | undefined): void {
    const doc = this.model.doc;
    const next = color && /^#[0-9a-f]{6}$/i.test(color) ? color : undefined;
    if (doc.settings.background === next) return;
    doc.settings.background = next;
    doc.updatedAt = nowIso();
    this.markDirty(doc.documentId);
    this.notify(false);
  }

  /** Background pattern: lines, dots, graph paper or none. `undefined` means
   *  "whatever the theme draws". Kept across theme switches: it is about the
   *  paper, not the palette. */
  setGridPattern(grid: GridPattern | undefined): void {
    const doc = this.model.doc;
    const next = asGridPattern(grid);
    if (doc.settings.grid === next) return;
    doc.settings.grid = next;
    doc.updatedAt = nowIso();
    this.markDirty(doc.documentId);
    this.notify(false);
  }

  /** TopBar button: light -> dark -> vanilla -> light. */
  cycleTheme(): void {
    const index = THEME_ORDER.indexOf(this.state.theme);
    this.setTheme(THEME_ORDER[(index + 1) % THEME_ORDER.length]);
  }

  togglePalette(): void {
    this.state.showPalette = !this.state.showPalette;
    trace.mark("ui", "ui:modal", { open: this.state.showPalette });
    this.notify();
  }

  toggleWebSearch(): void {
    this.state.showWebSearch = !this.state.showWebSearch;
    this.notify();
  }

  toggleOutliner(): void {
    this.state.showOutliner = !this.state.showOutliner;
    this.notify();
  }

  toggleInspector(): void {
    this.state.showInspector = !this.state.showInspector;
    this.notify();
  }

  toggleSidebar(): void {
    this.state.showSidebar = !this.state.showSidebar;
    this.notify();
  }

  setMode(mode: EditorMode): void {
    this.state.mode = mode;
    this.notify();
  }

  // -------------------------------------------------------------------------
  // Handwriting on a freeform canvas
  // -------------------------------------------------------------------------

  toggleInkMode(): void {
    this.setMode(this.state.mode === "ink" ? "select" : "ink");
  }

  /** The canvas rail's buttons: pick a tool, or put it down if already in hand. */
  pickInkTool(tool: InkSettings["tool"]): void {
    const putDown = this.state.mode === "ink" && this.state.ink.tool === tool;
    this.state.ink = { ...this.state.ink, tool };
    this.setMode(putDown ? "select" : "ink");
  }

  setInkSettings(patch: Partial<InkSettings>): void {
    this.state.ink = { ...this.state.ink, ...patch };
    this.notify();
  }

  private setCanvasInk(canvasId: string, ink: InkStroke[]): void {
    const node = this.model.node(canvasId);
    if (!node) return;
    const { ink: _replaced, ...rest } = node.style;
    const style = ink.length > 0 ? { ...rest, ink } : rest;
    const before = { w: node.style.width, h: node.style.height };
    // An ordinary setStyle: one undo step, and execOps grows the canvas with it.
    this.execOps([makeOp<Op & { type: "setStyle" }>("setStyle", { id: canvasId, style, prev: node.style })]);
    // A stroke inside the canvas moves no box: the full synchronous layout is
    // needed only when the canvas grew to fit it (the debounced one follows
    // either way). It used to run on every single stroke.
    const after = this.model.node(canvasId)?.style;
    if (after?.freeform && (after.width !== before.w || after.height !== before.h)) this.settleLayoutNow();
  }

  /** A freeform canvas, or a topic of the map: both take the pen. */
  canInk(id: string): boolean {
    const n = this.model.node(id);
    return !!n && (!!n.style.freeform || canInkTopic(this.sheet, id));
  }

  addInkStroke(canvasId: string, stroke: InkStroke): void {
    const node = this.model.node(canvasId);
    if (!node || !this.canInk(canvasId)) return trace.ignored("ink:add", "neither a canvas nor a map topic", { canvasId });
    if (stroke.path.length < 2) return trace.ignored("ink:add", "stroke has no samples", { canvasId });
    trace.applied("ink:add", { canvasId, samples: stroke.path.length / 2 });
    this.setCanvasInk(canvasId, [...inkStrokes(node.style), stroke]);
  }

  eraseInkStrokes(canvasId: string, erased: ReadonlySet<InkStroke>): void {
    const node = this.model.node(canvasId);
    if (!node || erased.size === 0) return trace.ignored("ink:erase", "nothing touched", { canvasId });
    trace.applied("ink:erase", { canvasId, strokes: erased.size });
    this.setCanvasInk(canvasId, inkStrokes(node.style).filter((s) => !erased.has(s)));
  }

  /** Attach a note to a canvas and open it for typing; an existing one just opens. */
  addCanvasNote(canvasId: string): string | null {
    const canvas = this.model.node(canvasId);
    if (!canvas?.style.freeform) {
      trace.ignored("canvas:note-add", "not a freeform canvas", { canvasId });
      return null;
    }
    this.state.shownCanvasNote = canvasId;
    const existing = freeformNote(this.sheet, canvasId);
    if (existing) {
      this.startEdit(existing.id);
      return existing.id;
    }
    const id = uid("n");
    this.execOps([
      makeOp<Op & { type: "createNode" }>("createNode", {
        id,
        nodeType: "floating",
        parentId: null,
        index: 0,
        title: "Note",
        titleRuns: [{ text: "Note" }],
        style: { chartNote: { chartId: canvasId }, align: "left" },
        position: { x: 0, y: 0, manual: false },
      }),
      makeOp<Op & { type: "setStyle" }>("setStyle", { id: canvasId, style: { ...canvas.style, canvasNote: id }, prev: canvas.style }),
    ]);
    this.settleLayoutNow();
    this.startEdit(id);
    trace.applied("canvas:note-add", { canvasId, noteId: id });
    return id;
  }

  /** Show notes / Hide notes. Hiding moves off the note, which a selection inside it would keep open. */
  toggleCanvasNote(canvasId: string): void {
    const note = freeformNote(this.sheet, canvasId);
    if (!note) return trace.ignored("canvas:note-toggle", "canvas has no note", { canvasId });
    if (this.state.shownCanvasNote === canvasId) {
      this.state.shownCanvasNote = null;
      const last = this.state.editingId ?? this.state.selection[this.state.selection.length - 1];
      if (chartNoteRoot(this.sheet, last) === note.id) return this.select(canvasId);
    } else {
      this.state.shownCanvasNote = canvasId;
    }
    this.notify();
  }

  removeCanvasNote(canvasId: string): void {
    const note = freeformNote(this.sheet, canvasId);
    if (!note) return trace.ignored("canvas:note-remove", "canvas has no note", { canvasId });
    if (this.state.shownCanvasNote === canvasId) this.state.shownCanvasNote = null;
    this.deleteNodes([note.id]);
    this.select(canvasId);
  }

  clearInk(canvasId: string): void {
    const node = this.model.node(canvasId);
    if (!node || inkStrokes(node.style).length === 0) return trace.ignored("ink:clear", "canvas has no ink", { canvasId });
    this.setCanvasInk(canvasId, []);
  }

  /**
   * Dev-only (perf spike): bulk-generate a balanced tree of `count` topics
   * under the root as a single op batch. Exposed via window.__rnode.
   */
  debugGenerateBalancedTree(count: number): { opsMs: number; totalNodes: number } {
    const sheet = this.sheet;
    const ops: Op[] = [];
    const queue: string[] = [sheet.rootNodeId];
    const BRANCH = 8;
    let created = 0;
    const t0 = performance.now();
    while (created < count && queue.length > 0) {
      const parentId = queue.shift()!;
      const isRoot = parentId === sheet.rootNodeId;
      for (let i = 0; i < BRANCH && created < count; i++) {
        const id = uid("n");
        ops.push(
          makeOp<Op & { type: "createNode" }>("createNode", {
            id,
            nodeType: isRoot ? "main" : "subtopic",
            parentId,
            index: 0,
            title: `Topic ${created}`,
          })
        );
        queue.push(id);
        created++;
      }
    }
    const opsMs = performance.now() - t0;
    this.execOps(ops);
    return { opsMs, totalNodes: Object.keys(sheet.nodes).length };
  }

  // -------------------------------------------------------------------------
  // Document management
  // -------------------------------------------------------------------------

  /**
   * ONE document is open at a time. The others are library entries — a
   * title for the sidebar and a stored body — loaded only when opened. These
   * helpers keep `state.library` (what the sidebar shows) in step with the
   * library and with the open map.
   */
  private activeEntry(): LibraryEntry {
    const d = this.model.doc;
    return {
      documentId: d.documentId,
      title: d.title,
      updatedAt: d.updatedAt,
      archived: d.archived ? true : undefined,
      unsaved: this.isDocDirty(d.documentId) ? true : undefined,
    };
  }

  /** Put or replace one entry of the sidebar list (synchronous: the UI shows it now). */
  private upsertEntry(entry: LibraryEntry): void {
    const list = this.state.library.filter((e) => e.documentId !== entry.documentId);
    list.push(entry);
    list.sort((a, b) => a.title.localeCompare(b.title) || a.documentId.localeCompare(b.documentId));
    this.state.library = list;
  }

  /** Reload the sidebar list from the library, with the open map as it is now. */
  private async refreshLibrary(): Promise<LibraryEntry[]> {
    let entries: LibraryEntry[] = [];
    try {
      entries = await this.library.list();
    } catch (e) {
      trace.error("library:list", String(e));
    }
    const activeId = this.model.doc.documentId;
    this.state.library = entries.filter((e) => e.documentId !== activeId);
    this.upsertEntry(this.activeEntry());
    this.notify(false);
    return entries;
  }

  /**
   * Move the open map to the library before another one replaces it. Its
   * body is serialized NOW (library.put does it before its first await), so
   * edits made after this call cannot leak into what was parked. A desktop
   * map with a file and nothing unsaved is parked without a body: it is read
   * back from its file when reopened.
   */
  private parkActive(): Promise<void> {
    this.commitDraftOnLeave();
    const doc = this.model.doc;
    const id = doc.documentId;
    const unsaved = this.isDocDirty(id);
    const body = !(this.adapter instanceof TauriStorageAdapter && this.docFilePaths.has(id) && !unsaved);
    this.upsertEntry({ ...this.activeEntry(), unsaved: unsaved ? true : undefined });
    const write = this.library.put(doc, { unsaved, body });
    write.catch((e: unknown) => {
      trace.error("library:park", String(e));
      this.toast(`Could not store "${doc.title}" in the browser — ${e instanceof Error ? e.message : String(e)}`);
    });
    return write;
  }

  /** Make `doc` THE open document (no parking: callers park first). */
  private activate(doc: RnodeDocument): void {
    this.model = new DocumentModel(doc);
    this.state.docs = [doc];
    // Documents loaded at startup are normalized by init(); a document opened
    // later has to get the same pass, or its legacy colour stamps would only
    // disappear after a restart.
    this.normalizeBranchColors(this.model.sheet);
    this.dropGroupPlaceholders(this.model.sheet);
    this.history.clear();
    // Each document keeps its own file: switching moves the single-file
    // adapter (and the asset store with it) to this document's file, or
    // clears it when the document has no file yet — so a never-saved
    // document can never write over another document's file.
    this.applyDocFile(doc.documentId);
    this.state.activeDocId = doc.documentId;
    // Everything below names things in the document being left.
    this.setSelectionTarget({ kind: "none" });
    this.state.relFrom = null;
    this.state.shownCanvasNote = null;
    this.state.drop = null;
    this.state.hoverId = null;
    this.state.editingId = null;
    this.state.search = "";
    this.state.searchResults = [];
    this.state.searchOpen = false;
    this.state.quizOpen = null;
    this.state.aiDiagramOpen = null;
    this.state.flashcardsOpen = null;
    this.upsertEntry(this.activeEntry());
    void this.library.setLastOpen(doc.documentId).catch(() => undefined);
    this.refreshSync();
    this.focusRoot();
    this.notify();
    this.scheduleLayout(false);
  }

  /** The stored body of a library entry: the library's copy, or (desktop) its file. */
  private async loadFromLibrary(id: string): Promise<RnodeDocument | null> {
    let raw: RnodeDocument | null = null;
    try {
      raw = await this.library.get(id);
      const path = this.docFilePaths.get(id);
      if (!raw && path && this.adapter instanceof TauriStorageAdapter) raw = await this.adapter.readDocumentAt(path);
    } catch (e) {
      trace.error("library:get", String(e));
      return null;
    }
    return raw ? this.validateImportedDoc(raw) : null;
  }

  /**
   * A fresh unsaved document. The kind is chosen here, once, at creation:
   * a mind map, or a draw.io-style diagram (its own document type, on pages;
   * it is not one of a mind map's structures).
   */
  /** Centre the view on the first shape of a fresh diagram, near the top of the page. */
  private centerDiagramCamera(doc: RnodeDocument): void {
    const sheet0 = doc.sheets[0];
    const page = sheet0?.nodes[sheet0.rootNodeId];
    if (!page) return;
    const first = sheet0.nodes[page.childrenIds[0]];
    const at = first?.style.freeformPosition ?? { x: 120, y: 120 };
    this.state.camera = { scale: 1, x: page.position.x + at.x + 60, y: page.position.y + at.y + 30 + 120 };
  }

  newDocument(kind: "map" | "diagram" = "diagram"): void {
    void this.parkActive();
    const doc = kind === "diagram" ? DocumentModel.blankDiagram("Untitled diagram") : DocumentModel.blank("Untitled map");
    if (kind !== "diagram") doc.settings.theme = "light";
    this.activate(doc);
    if (kind === "diagram") this.centerDiagramCamera(doc);
    this.markDirty(doc.documentId); // new doc not persisted until the user saves
    this.upsertEntry(this.activeEntry());
    this.notify();
    this.toast(kind === "diagram" ? "New diagram created" : "New document created");
  }

  /** Create a doc from the roadmap template in the library; returns its id. */
  duplicateSample(): string {
    const doc = DocumentModel.sample();
    doc.settings.theme = "light";
    void this.library.put(doc, { unsaved: true });
    this.markDirty(doc.documentId);
    this.upsertEntry({ documentId: doc.documentId, title: doc.title, updatedAt: doc.updatedAt, unsaved: true });
    this.notify();
    return doc.documentId;
  }

  async duplicateDocument(id: string): Promise<void> {
    const src = id === this.model.doc.documentId ? this.model.doc : await this.loadFromLibrary(id);
    if (!src) return;
    const copy: RnodeDocument = structuredClone(src);
    copy.documentId = uid("d");
    copy.title = src.title + " (copy)";
    copy.createdAt = nowIso();
    copy.updatedAt = nowIso();
    // The copy goes to the library, not on screen — as before, duplicating
    // does not switch maps.
    await this.library.put(copy, { unsaved: true });
    this.markDirty(copy.documentId);
    this.upsertEntry({ documentId: copy.documentId, title: copy.title, updatedAt: copy.updatedAt, archived: copy.archived ? true : undefined, unsaved: true });
    this.notify();
    // Desktop: the copy has no file yet, so its images are read from the
    // scratch file until its first Save as — and the source's images live in
    // the SOURCE's file. Copy them across now, or the copy shows empty frames
    // and its Save as reports every picture as "could not be copied".
    let skipped = 0;
    const assetStore = getAssetStore();
    const from = this.docFilePaths.get(id);
    if (this.adapter instanceof TauriStorageAdapter && assetStore instanceof TauriAssetStore && from && src.sheets[0]) {
      try {
        skipped = await assetStore.copyBetween(from, null, [...referencedAssetIds(src.sheets[0])]);
      } catch (e) {
        trace.error("duplicate:assets", String(e));
        this.toast("Document duplicated — its images could not be copied");
        return;
      }
    }
    this.toast(skipped > 0 ? `Document duplicated — ${skipped} image${skipped === 1 ? "" : "s"} missing from the source` : "Document duplicated");
  }

  /** Edits of stored maps still running, by map: the tail of each map's queue. */
  private parkedEdits = new Map<string, Promise<void>>();

  /**
   * Change a stored (not open) map: load it, apply `edit`, park it back as
   * unsaved. The open map is edited in place by the callers instead. Edits of
   * one map run in order: two at once would each start from the old copy.
   */
  private editParked(id: string, edit: (doc: RnodeDocument) => void): Promise<RnodeDocument | null> {
    const run = (this.parkedEdits.get(id) ?? Promise.resolve()).then(() => this.editParkedOnce(id, edit));
    const settled: Promise<void> = run.then(() => undefined, () => undefined).then(() => {
      if (this.parkedEdits.get(id) === settled) this.parkedEdits.delete(id);
    });
    this.parkedEdits.set(id, settled);
    return run;
  }

  /** `loadFromLibrary` for a map about to be opened: never a copy that a
   *  rename or an archive is still changing, or changed during the read. */
  private async loadToOpen(id: string): Promise<RnodeDocument | null> {
    for (;;) {
      const editing = this.parkedEdits.get(id);
      if (editing) await editing;
      const rev = this.revOf(id);
      const doc = await this.loadFromLibrary(id);
      if (!this.parkedEdits.has(id) && this.revOf(id) === rev) return doc;
    }
  }

  private async editParkedOnce(id: string, edit: (doc: RnodeDocument) => void): Promise<RnodeDocument | null> {
    const listed = (): boolean => this.state.library.some((e) => e.documentId === id);
    const doc = await this.loadFromLibrary(id);
    // Closed while it was being read: writing it back would bring it back.
    if (!doc || !listed()) return null;
    const live = this.model.doc;
    if (live.documentId === id) {
      // Opened meanwhile: the copy just read is older than the one on screen.
      edit(live);
      live.updatedAt = nowIso();
      this.markDirty(id);
      this.upsertEntry(this.activeEntry());
      this.notify();
      return live;
    }
    edit(doc);
    doc.updatedAt = nowIso();
    await this.library.put(doc, { unsaved: true });
    if (!listed()) return null;
    this.markDirty(id);
    this.upsertEntry({ documentId: id, title: doc.title, updatedAt: doc.updatedAt, archived: doc.archived ? true : undefined, unsaved: true });
    this.notify();
    return doc;
  }

  renameDocument(id: string, title: string): void {
    if (id !== this.model.doc.documentId) {
      void this.editParked(id, (d) => {
        d.title = title;
      }).then((doc) => {
        if (doc) void this.syncFileNameToTitle(doc);
      });
      return;
    }
    const doc = this.model.doc;
    doc.title = title;
    doc.updatedAt = nowIso();
    // Desktop: the file on disk takes the new name NOW, for any document,
    // not at the next save. Fire-and-forget — the rename reports its own
    // outcome and must not make renaming in the GUI feel like a blocking
    // operation.
    void this.syncFileNameToTitle(doc);
    this.markDirty(id);
    this.upsertEntry(this.activeEntry());
    this.notify();
  }

  toggleArchive(id: string): void {
    if (id !== this.model.doc.documentId) {
      void this.editParked(id, (d) => {
        d.archived = !d.archived;
      });
      return;
    }
    this.model.doc.archived = !this.model.doc.archived;
    this.markDirty(id);
    this.upsertEntry(this.activeEntry());
    this.notify();
  }

  /**
   * "Close document": take the map off the list. Web: its copy in browser
   * storage is removed (a file saved on disk is untouched). Desktop: only the
   * entry goes; the file stays. Closing the open map opens the next one, or a
   * blank map when none is left.
   */
  async deleteDocument(id: string): Promise<void> {
    const wasActive = id === this.model.doc.documentId;
    // A deleted document has nothing left to save; keeping its counters
    // would make the close guard ask about a map that no longer exists.
    this.editRev.delete(id);
    this.savedRev.delete(id);
    this.state.library = this.state.library.filter((e) => e.documentId !== id);
    if (wasActive) {
      const nextEntry = this.state.library.find((e) => !e.archived) ?? this.state.library[0];
      const next = nextEntry ? await this.loadToOpen(nextEntry.documentId) : null;
      if (next) {
        this.activate(next);
        if (nextEntry?.unsaved && !this.isDocDirty(next.documentId)) this.markDirty(next.documentId);
      } else {
        const doc = DocumentModel.blankDiagram("Untitled diagram");
        // Through activate, like every other map: it drops the closed map's
        // undo history (Ctrl+Z replayed it on the blank and threw), and it
        // clears the file pointer. The blank belongs to NO file: an adapter
        // still pointing at the deleted document's file would have the next
        // Ctrl+S refused by the overwrite guard, stranding the new document.
        this.activate(doc);
        this.centerDiagramCamera(doc);
        this.markDirty(this.model.doc.documentId); // a blank nobody has saved
        this.upsertEntry(this.activeEntry());
      }
    }
    this.docFilePaths.delete(id);
    try {
      await this.library.remove(id);
    } catch (e) {
      trace.error("library:remove", String(e));
      this.toast(`Could not remove the map from browser storage — ${e instanceof Error ? e.message : String(e)}`);
    }
    this.refreshSync();
    this.notify();
  }

  /**
   * Point the desktop adapter and the asset store at the file that belongs
   * to `id` — both roots always move together (the T19 trap). Documents
   * without a file (new, duplicated, imported from a portable file) clear
   * the pointer, making their first save a "Save as…" instead of an
   * overwrite of whatever file was open before.
   */
  private applyDocFile(id: string | null): void {
    if (!(this.adapter instanceof TauriStorageAdapter)) return;
    const path = id ? (this.docFilePaths.get(id) ?? null) : null;
    this.adapter.setRoot(path);
    const assetStore = getAssetStore();
    if (assetStore instanceof TauriAssetStore) assetStore.setRoot(path);
  }

  /**
   * Open another map from the library. The target is loaded FIRST — a map
   * that cannot be read leaves the open one where it is — then the open map
   * is parked (with its unsaved changes, marked as such) and leaves memory.
   */
  async switchToDoc(id: string): Promise<void> {
    if (id === this.model.doc.documentId) return;
    this.commitDraftOnLeave();
    const entry = this.state.library.find((e) => e.documentId === id);
    const doc = await this.loadToOpen(id);
    if (!doc) {
      this.toast(`Cannot open "${entry?.title ?? "document"}" — ${documentLoadErrorLabel("incompatible-schema")}`);
      return;
    }
    if (id === this.model.doc.documentId) return; // a second click already opened it
    void this.parkActive();
    this.activate(doc);
    // Each document keeps its own unsaved state: coming back to a map edited
    // earlier must still say so — in this session (the counters) and after a
    // restart (the library's flag).
    if (entry?.unsaved && !this.isDocDirty(id)) this.markDirty(id);
    this.refreshSync();
    this.notify();
  }

  setSheetTitle(title: string): void {
    const sheet = this.sheet;
    this.execOps([makeOp<Op & { type: "setSheetTitle" }>("setSheetTitle", { title, prev: sheet.title })]);
  }

  // -------------------------------------------------------------------------
  // Export
  // -------------------------------------------------------------------------

  exportJson(): void {
    const json = JSON.stringify(this.model.doc, null, 2);
    trace.mark("data", "data:serialize", { format: "json", chars: json.length });
    trace.mark("data", "data:export", { format: "json" });
    const blob = new Blob([json], { type: "application/json" });
    this.download(blob, this.docFileName());
    this.toast("Document exported as JSON");
  }

  exportMarkdown(): void {
    const md = this.toMarkdown(this.sheet, this.sheet.rootNodeId, 0);
    const blob = new Blob([md], { type: "text/markdown" });
    this.download(blob, `${this.model.doc.title.replace(/[^\w-]+/g, "_")}.md`);
    this.toast("Document exported as Markdown");
  }

  private toMarkdown(sheet: Sheet, id: string, depth: number): string {
    const node = sheet.nodes[id];
    if (!node) return "";
    const bullet = depth === 0 ? `# ${node.title}` : `${"-".repeat(1)} ${node.title}`;
    const prefix = depth === 0 ? "" : "  ".repeat(depth - 1);
    let out = depth === 0 ? `${bullet}\n` : `${prefix}- ${node.title}\n`;
    for (const c of node.childrenIds) out += this.toMarkdown(sheet, c, depth + 1);
    return out;
  }

  private download(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** Public wrapper: the view exports a single topic as an image through it. */
  downloadBlob(blob: Blob, filename: string): void {
    this.download(blob, filename);
  }
}
