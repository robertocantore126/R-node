import { topicClipboardFromHtml } from "../editor/topicClipboard";
import { canInkTopic, FREEFORM_HEADER, freeformOwner, isBarePicture, isDiagramPage, isFreeTransform } from "../core/freeform";
import { appendInkSample, inkStrokeHit, inkStrokes } from "../core/ink";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type MouseEvent as RMouseEvent, type PointerEvent as RPointerEvent } from "react";
import { useStore } from "../editor/context";
import { viewSize } from "../editor/view";
import { setExportPngHandler, setExportSvgHandler, setExportPdfHandler, setExportHtmlHandler, setExportNodeImageHandler } from "../editor/exportBridge";
import { Renderer, ROTATE_STEM, toItemAxes, toItemVector, type RenderState } from "../render/renderer";
import { getVisualFlags, subscribeVisualFlags } from "../render/visualFlags";
import { THEMES, vignetteFor } from "../render/theme";
import { sheetToSvg } from "../export/svg";
import { sheetToHtmlViewer } from "../export/htmlViewer";
import { editorMapToPdf } from "../export/editorPdf";
import { getAssetStore } from "../persist/assets";
import { screenToWorld, wheelZoomFactor, worldToScreen } from "../render/viewport";
import { imageResolver, measureNode } from "../layout/mindmap";
import { anchorAt, borderAnchor, dragElbowSegment, innerPoints, worldWaypoints } from "../layout/relationship";
import { masonryDropAt, resizeTile, tileEdgesAt, tileSpan, type TileEdges } from "../layout/masonry";
import { createCanvasTextMeasurer, chartGrowDelta, chartGrowPitch, chartSlotIndex, GALLERY_CAPTION_SIZE, galleryInsertIndex, GROUP_LABEL_FONT, MAX_IMAGE_W, minTopicWidth } from "../layout/measure";
import { isDescendantOf } from "../core/tree";
import { slotKey } from "../core/ops";
import { defaultSideWidth, sideDropRect } from "../layout/sideImages";
import { inkOrigin } from "../layout/inkOrigin";
import { nearestImageSide } from "./imageDrop";
import { SHAPE_DRAG_TYPE } from "./ShapeLibrary";
import { FreeformInsertMenu, type FreeformInsertAt } from "./FreeformInsertMenu";
import { DiagramPalette } from "./DiagramPalette";
import { groupShown } from "../layout/groups";
import { WEB_ITEM_DRAG_TYPE, type WebItem } from "../editor/webSearch";
import { listShapes } from "../editor/shapeLibrary";
import type { ImageSlot, MindNode, Relationship, Sheet } from "../core/types";
import { RichEditor } from "./RichEditor";
import { NodeContextMenu, type CtxMenuState } from "./NodeContextMenu";
import { GroupContextMenu, type GroupMenuState } from "./GroupContextMenu";
import { TouchGestures } from "./touchGestures";
import { createCanvasGestureMachine, gestureHoldsKeyboard, IDLE_GESTURE, isResizeGesture, type CanvasGesture, type ResizeHandle } from "./canvasGesture";
import { registerInspectable, type Machine } from "../editor/machine";
import { CaptionField } from "./CaptionField";
import { installTrace, trace } from "../dev/trace";
import { fetchImageAsFile, firstImageFile, firstUriFromList, imageFiles } from "../editor/externalImage";

/**
 * Accept OS file drags (Explorer) and browser image-URL drags (text/uri-list);
 * anything else (text, links) is left to the browser default.
 */
function acceptsExternalDrop(dt: DataTransfer): boolean {
  const types = [...dt.types];
  return types.includes("Files") || types.includes("text/uri-list");
}

/**
 * Coalesce paints to one per displayed frame.
 *
 * This used to call fn() synchronously on every store notification. Measured
 * on a 3024-node map: TWO full repaints per wheel event at the same
 * millisecond — the store subscription paints, then React re-renders and an
 * effect paints again — and neither was aligned to the display refresh. Each
 * paint was only ~6ms, well inside the 16.7ms budget, but several of them can
 * land in one frame while a fast wheel outruns the screen, which is exactly
 * how stutter is produced out of individually fast frames.
 *
 * rAF fixes both at once: repeated notifications inside a frame collapse into
 * a single paint, and it happens when the compositor is about to present.
 *
 * The caveat that kept this out before is real — rAF never fires while the
 * webview is not compositing (minimised window, hidden tab), which would
 * freeze the map — so a timer falls back to painting directly.
 */
let paintRaf: number | null = null;
let paintFallback: ReturnType<typeof setTimeout> | null = null;
let paintPending: (() => void) | null = null;

type Placements = Map<string, { x: number; y: number }>;

/** How long topics take to glide when a picture on a border needs room. */
const GLIDE_MS = 280;

/** Where gliding topics are shown at `now`: slow at both ends, no jerk. */
function glidePositions(glide: { start: number; from: Placements; to: Placements | null }, now: number): Placements {
  if (!glide.to) return glide.from;
  const t = Math.max(0, Math.min(1, (now - glide.start) / GLIDE_MS));
  const k = t * t * (3 - 2 * t);
  const out: Placements = new Map();
  for (const [id, end] of glide.to) {
    const a = glide.from.get(id) ?? end;
    out.set(id, { x: a.x + (end.x - a.x) * k, y: a.y + (end.y - a.y) * k });
  }
  return out;
}

function schedulePaint(fn: () => void): void {
  paintPending = fn;
  if (paintRaf !== null) return; // already queued for this frame
  const run = (): void => {
    paintRaf = null;
    if (paintFallback !== null) {
      clearTimeout(paintFallback);
      paintFallback = null;
    }
    const pending = paintPending;
    paintPending = null;
    pending?.();
  };
  paintRaf = requestAnimationFrame(run);
  paintFallback = setTimeout(() => {
    if (paintRaf === null) return;
    cancelAnimationFrame(paintRaf);
    run();
  }, 100);
}

/** Paint right away, dropping a paint already queued (it would only repeat
 *  this one). For callbacks that run before the browser paints the frame. */
function paintNow(fn: () => void): void {
  if (paintRaf !== null) {
    cancelAnimationFrame(paintRaf);
    paintRaf = null;
  }
  if (paintFallback !== null) {
    clearTimeout(paintFallback);
    paintFallback = null;
  }
  paintPending = null;
  fn();
}

/** Where the current press started and how far it has travelled. What the
 *  press is DOING is the gesture machine (canvasGesture.ts). */
interface PressTrack {
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  moved: boolean;
}

/** What an arrow dragged out of a connection handle looks like: draw.io's
 *  default edge — solid, straight, one head at the target. */
/** draw.io's grid: items snap to it while dragged or resized in a canvas (Alt: free). */
const GRID = 10;

const NEW_ARROW: Pick<Relationship, "connector" | "lineStyle" | "endArrow"> = { connector: "straight", lineStyle: "solid", endArrow: "triangle" };

/** Extra box width some shapes add beyond the text width (mirrors measure.ts). */
function shapeWidthAllowance(n: MindNode): number {
  const shape = n.style.shape ?? "rounded";
  const fs = n.style.fontSize ?? 14;
  return shape === "diamond" ? fs : shape === "hexagon" ? 14 : 0;
}

const overlayMeasurer = createCanvasTextMeasurer();

/**
 * `imageResolver` memoized on the sheet's attachments. Keyed on the array AND
 * its length, not on the sheet: an imported picture's card is
 * `attachments.push`ed in place, so neither the sheet nor the array changes
 * identity — the old key kept a resolver that had never heard of the new
 * image, and the editing overlay measured that topic as if it had none.
 */
let lastResolverList: Sheet["attachments"] | null = null;
let lastResolverLen = -1;
let lastResolver: ReturnType<typeof imageResolver> | null = null;
function overlayImageResolver(sheet: Sheet): ReturnType<typeof imageResolver> {
  if (lastResolverList !== sheet.attachments || lastResolverLen !== sheet.attachments.length || !lastResolver) {
    lastResolverList = sheet.attachments;
    lastResolverLen = sheet.attachments.length;
    lastResolver = imageResolver(sheet);
  }
  return lastResolver;
}

/** How close to the edge of a seamless gallery's picture a press resizes it. */
const TILE_EDGE_PX = 8;

const tileCursor = ({ ex, ey }: TileEdges): string => (!ey ? "ew-resize" : !ex ? "ns-resize" : ex === ey ? "nwse-resize" : "nesw-resize");

export function CanvasView(): JSX.Element {
  const store = useStore();
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const lastSceneKeyRef = useRef<string>("");
  const wheelZoomRef = useRef<boolean>(false);
  const wheelZoomTimerRef = useRef<number | null>(null);
  const collapseSnapRef = useRef<{
    id: string;
    rev: number;
    oldSnap: Map<string, { x: number; y: number; w: number; h: number }>;
  } | null>(null);
  const tweenRef = useRef<{
    rev: number;
    start: number;
    toggledId: string;
    oldSnap: Map<string, { x: number; y: number; w: number; h: number }>;
    newSnap: Map<string, { x: number; y: number; w: number; h: number }>;
  } | null>(null);
  /** Topics gliding to a new layout: from where they were shown to where they are. */
  const glideRef = useRef<{ start: number; rev: number; from: Placements; to: Placements | null } | null>(null);
  const rendererRef = useRef<Renderer | null>(null);
  const sizeRef = useRef({ w: viewSize.w, h: viewSize.h, left: 0, top: 0 });
  const dragRef = useRef<PressTrack>({ startX: 0, startY: 0, lastX: 0, lastY: 0, moved: false });
  const gestureRef = useRef<Machine<CanvasGesture> | null>(null);
  if (!gestureRef.current) gestureRef.current = createCanvasGestureMachine();
  const gesture = gestureRef.current;
  /** Mirrors the machine so the cursor follows a gesture as it starts and ends. */
  const [gestureKind, setGestureKind] = useState<CanvasGesture["kind"]>("idle");
  useEffect(() => {
    registerInspectable(gesture);
    return gesture.subscribe(() => setGestureKind(gesture.state.kind));
  }, [gesture]);
  // True when an overlay pan actually moved (so a right-drag doesn't leave a
  // browser context menu behind; a plain right-click keeps the native menu).
  const panMovedRef = useRef(false);
  const [, force] = useState(0);
  const panning = gestureKind === "pan";
  const resizing = isResizeGesture(gestureKind);
  const [resizeHover, setResizeHover] = useState(false);
  const [imgResizeHover, setImgResizeHover] = useState(false);
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  // Right-click context menu: null = closed, otherwise the wrap-space cursor
  // position and the right-clicked topic (see onContextMenu).
  const [ctxMenu, setCtxMenu] = useState<CtxMenuState | null>(null);
  // Right-click on a group's line, title, or interior: its own menu.
  const [groupMenu, setGroupMenu] = useState<GroupMenuState | null>(null);
  /** The double-click picker over a freeform canvas (text or a shape). */
  const [ffInsert, setFfInsert] = useState<FreeformInsertAt | null>(null);
  const closeFfInsert = useCallback(() => setFfInsert(null), []);
  // Inline caption field of a gallery / chart cell (double click on a cell):
  // which cell it is editing. A plain <input> over the title band — not the
  // Lexical overlay — so it owns none of the §3 parity contract.
  const [captionEdit, setCaptionEdit] = useState<{ nodeId: string; index: number } | null>(null);
  // Inline title field for a group's tab (double-click on its line/tab or
  // "Rename group" from the group menu).
  const [groupTitleEdit, setGroupTitleEdit] = useState<string | null>(null);
  // A group deleted (shortcut, its last topic deleted...) while its menu or
  // title field is up: both close for good, so an undo does not pop them back.
  useEffect(() => {
    const exists = (id: string): boolean => store.sheet.boundaries.some((g) => g.id === id);
    if (groupMenu && !exists(groupMenu.groupId)) setGroupMenu(null);
    if (groupTitleEdit && !exists(groupTitleEdit)) setGroupTitleEdit(null);
  }, [state, groupMenu, groupTitleEdit, store]);
  // Ghost preview of an image being dragged to another node (internal
  // reassignment): world coords of the cursor + the image to draw. Read by
  // paint/currentRenderState on every frame; the renderer draws the cached
  // bitmap semi-transparent until the drop lands.
  // True once the user has touched the canvas (pointer/wheel/click): the
  // startup auto-fit must NOT override a view the user has already started
  // to use — otherwise the fit fires right after a click and the camera
  // "jumps" under the cursor.
  const interactedRef = useRef(false);
  const ghostRef = useRef<NonNullable<RenderState["ghostImage"]> | null>(null);
  // Marquee preview: ids of the topics inside the drag box, live-updated on
  // every move so the canvas can paint the "will be selected" rings (the
  // box itself is a DOM div; the rings need canvas repaints).
  const marqueeSelRef = useRef<Set<string> | null>(null);
  // External drag (Explorer / browser): DOM ghost that follows the cursor.
  // `src` is either an objectURL (revoke on cleanup) or the image URL from
  // text/uri-list. Resolved once per drag, positioned via the el ref (no
  // React re-render on every dragover).
  const extGhostRef = useRef<{ src: string; revoke: boolean } | null>(null);
  const extGhostElRef = useRef<HTMLImageElement | null>(null);
  // Side of the target node the external drag is hovering (for the snapped
  // ghost preview and the drop). null = not over a node.
  const extDropSideRef = useRef<ImageSlot | null>(null);
  /** Live insertion caret for a gallery cell drag (T25) — see RenderState. */
  const galleryDropRef = useRef<RenderState["galleryDrop"]>(null);
  /** The border a dragged picture is close to — see RenderState. */
  const sideDropRef = useRef<RenderState["sideDrop"]>(null);
  /** Live previews of a relationship / chart slider drag — see RenderState. */
  const relDraftRef = useRef<RenderState["relDraft"]>(null);
  const chartGrowRef = useRef<RenderState["chartGrow"]>(null);
  /** The stroke being written, and the strokes the eraser has touched. */
  const inkDraftRef = useRef<RenderState["inkDraft"]>(null);
  const inkErasedRef = useRef<RenderState["inkErased"]>(null);
  /** Cursor over a relationship handle or a chart slider (null = none). */
  const [handleCursor, setHandleCursor] = useState<string | null>(null);
  const [extGhostSrc, setExtGhostSrc] = useState<string | null>(null);
  const [, setVisualTick] = useState(0);

  const paint = useCallback(() => {
    const renderer = rendererRef.current;
    const canvas = canvasRef.current;
    if (!renderer || !canvas) return;
    const { w, h } = sizeRef.current;
    const s = store.getSnapshot();
    const rs: RenderState = {
      sheet: store.sheet,
      rev: store.revision, // shares the placement with the hit tests of this turn
      camera: s.camera,
      selection: new Set(s.selection),
      editingId: s.editingId,
      hoverId: s.hoverId,
      drop: s.drop,
      themeName: s.theme,
      background: s.background,
      grid: s.grid,
      viewW: w,
      viewH: h,
      relSel: s.relSel,
      groupSel: s.groupSel,
      showLinks: s.showLinks,
      summarySel: s.summarySel,
      imageSel: s.imageSel,
      imageSlot: s.imageSlot,
      gallerySel: s.gallerySel,
      ghostImage: ghostRef.current,
      galleryDrop: galleryDropRef.current,
      sideSel: s.sideSel,
      sideDrop: sideDropRef.current,
      marqueeSel: marqueeSelRef.current,
      relDraft: relDraftRef.current,
      chartGrow: chartGrowRef.current,
      shownCanvasNote: s.shownCanvasNote,
      inkDraft: inkDraftRef.current,
      inkErased: inkErasedRef.current,
      searchMatches: s.searchOpen && s.search ? new Set(s.searchResults) : null,
      searchCurrent: s.searchOpen && s.searchResults.length > 0 ? s.searchResults[s.searchIndex] : null,
    };
    const flags = getVisualFlags();
    const rev = store.revision;
    if (collapseSnapRef.current && rev !== collapseSnapRef.current.rev) {
      const snap = collapseSnapRef.current;
      collapseSnapRef.current = null;
      if (flags.animateCollapse) {
        tweenRef.current = {
          rev,
          start: performance.now(),
          toggledId: snap.id,
          oldSnap: snap.oldSnap,
          newSnap: renderer.snapshotPlacements(rs),
        };
      }
    }
    if (tweenRef.current && tweenRef.current.rev !== rev) {
      tweenRef.current = null;
    }
    let tweenActive = false;
    let gliding = false;
    if (tweenRef.current) {
      const tw = tweenRef.current;
      const elapsed = performance.now() - tw.start;
      const t = Math.min(1, elapsed / 160);
      if (t >= 1) {
        tweenRef.current = null;
      } else {
        tweenActive = true;
        const ease = 1 - Math.pow(1 - t, 3);
        const origin = tw.oldSnap.get(tw.toggledId) ?? tw.newSnap.get(tw.toggledId);
        const tweenMap = new Map<string, { x: number; y: number; alpha: number; w?: number; h?: number }>();
        for (const [id, nw] of tw.newSnap) {
          const old = tw.oldSnap.get(id);
          if (old) {
            tweenMap.set(id, {
              x: old.x + (nw.x - old.x) * ease,
              y: old.y + (nw.y - old.y) * ease,
              alpha: 1,
            });
          } else if (origin) {
            tweenMap.set(id, {
              x: origin.x + (nw.x - origin.x) * ease,
              y: origin.y + (nw.y - origin.y) * ease,
              alpha: ease,
            });
          }
        }
        if (origin) {
          for (const [id, old] of tw.oldSnap) {
            if (tw.newSnap.has(id)) continue;
            tweenMap.set(id, {
              x: old.x + (origin.x - old.x) * ease,
              y: old.y + (origin.y - old.y) * ease,
              alpha: 1 - ease,
              w: old.w,
              h: old.h,
            });
          }
        }
        rs.tween = tweenMap;
      }
    }

    if (glideRef.current && !tweenActive) {
      const glide = glideRef.current;
      const now = performance.now();
      if (!glide.to || glide.rev !== rev) {
        // A new layout, maybe mid-glide: carry on from what is on screen.
        const to = renderer.snapshotPlacements(rs);
        const same = glide.to && glide.to.size === to.size && [...to].every(([id, p]) => glide.to!.get(id)?.x === p.x && glide.to!.get(id)?.y === p.y);
        if (glide.to && !same) {
          glide.from = glidePositions(glide, now);
          glide.start = now;
        }
        glide.to = to;
        glide.rev = rev;
      }
      if (now - glide.start >= GLIDE_MS) glideRef.current = null;
      else {
        const at = glidePositions(glide, now);
        const moved = new Map<string, { x: number; y: number; alpha: number }>();
        for (const [id, p] of at) {
          const end = glide.to.get(id)!;
          if (Math.abs(p.x - end.x) > 0.05 || Math.abs(p.y - end.y) > 0.05) moved.set(id, { x: p.x, y: p.y, alpha: 1 });
        }
        gliding = true;
        if (moved.size > 0) rs.tween = moved;
      }
    }

    const inkLen = inkDraftRef.current?.stroke.path.length ?? 0;
    const erasedLen = inkErasedRef.current?.size ?? 0;
    const moving = gesture.state.kind === "pan" || wheelZoomRef.current || tweenActive;
    const flagsKey = `${flags.taper ? 1 : 0}${flags.mutedDeep ? 1 : 0}${flags.flatShadow ? 1 : 0}${flags.accentStrip ? 1 : 0}${flags.rootPolish ? 1 : 0}${flags.junctions ? 1 : 0}${flags.softSelect ? 1 : 0}${flags.lod ? 1 : 0}${flags.vignette ? 1 : 0}${flags.overlayLayer ? 1 : 0}${flags.sceneCache ? 1 : 0}${flags.batchedPaths ? 1 : 0}${flags.motionQuality ? 1 : 0}`;
    // Links (invisible groups) appear with the selection: the scene cache
    // must repaint when the set of shown links changes.
    const linksKey = store.sheet.boundaries.some((g) => g.link)
      ? store.sheet.boundaries.filter((g) => g.link && groupShown(g, rs)).map((g) => g.id).join(",")
      : "";
    const sceneContentKey = `${linksKey}|${rev}|${w}|${h}|${s.theme}|${s.background ?? ""}|${s.grid ?? ""}|0|${s.editingId ?? ""}|${tweenActive || gliding ? performance.now() : 0}|${inkLen}|${erasedLen}|${flagsKey}`;
    const sceneKey = `${s.camera.x}|${s.camera.y}|${s.camera.scale}|${moving ? 1 : 0}|${wheelZoomRef.current ? 1 : 0}|${sceneContentKey}`;
    rs.moving = moving;
    rs.zooming = wheelZoomRef.current;
    rs.sceneContentKey = sceneContentKey;
    if (flags.overlayLayer && lastSceneKeyRef.current === sceneKey) {
      renderer.renderOverlayOnly(rs);
    } else {
      lastSceneKeyRef.current = sceneKey;
      renderer.render(rs);
    }
    if (tweenActive || gliding) {
      schedulePaint(paint);
    }
  }, [store]);

  const schedule = useCallback(() => {
    schedulePaint(paint);
  }, [paint]);

  /** Back to idle, and drop every live preview the gesture was painting. */
  const endGesture = useCallback((event: string): void => {
    if (gesture.state.kind === "idle") return;
    gesture.to(IDLE_GESTURE, event);
    ghostRef.current = null;
    galleryDropRef.current = null;
    sideDropRef.current = null;
    marqueeSelRef.current = null;
    relDraftRef.current = null;
    chartGrowRef.current = null;
    inkDraftRef.current = null;
    inkErasedRef.current = null;
    setMarquee(null);
    schedule();
  }, [gesture, schedule]);

  /** Abandon the gesture and undo its ephemeral edits: nothing is committed. */
  const cancelGesture = useCallback((reason: string): void => {
    const g = gesture.state;
    if (g.kind === "idle") return;
    endGesture(`cancel:${reason}`);
    if (g.kind === "node-drag") store.cancelNodeDrag();
    else if (g.kind === "group-drag") store.cancelGroupDrag();
    else if (g.kind === "boundary-drag") store.cancelBoundaryDrag();
    else if (g.kind === "resize-topic") store.cancelResize();
    else if (g.kind === "resize-freeform") store.cancelCanvasResize();
    else if (g.kind === "resize-item") store.cancelItemResize();
    else if (g.kind === "transform-topic") store.cancelTopicTransform();
    else if (g.kind === "rotate-item") store.cancelItemRotate();
    else if (g.kind === "resize-image" || g.kind === "resize-side-image") store.cancelImageResize();
    else if (g.kind === "slide-side-image") store.cancelSideImageDrag();
    else if (g.kind === "resize-tile") {
      store.cancelImageResize();
      store.selectGalleryCell(g.nodeId, g.index);
    }
    else if (g.kind === "move-image") store.setDrop(null);
    trace.applied("gesture:cancel", { kind: g.kind, reason });
  }, [gesture, endGesture, store]);

  // During a gesture with something to commit, Escape abandons it and other
  // keys wait: Delete or undo would change the document under the drag. In
  // capture, so App's shortcuts never see them.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const g = gesture.state;
      if (!gestureHoldsKeyboard(g) || ["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === "Escape") cancelGesture("escape");
      else trace.ignored("keydown", "gesture-in-progress", { key: e.key, gesture: g.kind });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [gesture, cancelGesture]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Image decodes finish asynchronously; the repaint callback brings them
    // on screen without waiting for the next user gesture.
    const renderer = new Renderer(canvas, {
      onRepaint: () => {
        lastSceneKeyRef.current = "";
        schedule();
      },
      overlayCanvas: overlayCanvasRef.current,
      opaque: true,
    });
    rendererRef.current = renderer;
    const unsubFlags = subscribeVisualFlags(() => {
      lastSceneKeyRef.current = "";
      setVisualTick((t) => t + 1);
      schedule();
    });
    store.onSoftMove = () => {
      if (!getVisualFlags().animateCollapse) return;
      const now = performance.now();
      const glide = glideRef.current;
      const from = glide?.to ? glidePositions(glide, now) : renderer.snapshotPlacements(renderStateRef.current());
      glideRef.current = { start: now, rev: store.revision, from, to: null };
    };
    store.onBeforeCollapse = (id) => {
      if (!getVisualFlags().animateCollapse) return;
      const { w, h } = sizeRef.current;
      const s = store.getSnapshot();
      const rev = store.revision;
      collapseSnapRef.current = {
        id,
        rev,
        oldSnap: renderer.snapshotPlacements({
          sheet: store.sheet,
          camera: s.camera,
          selection: new Set(s.selection),
          editingId: s.editingId,
          hoverId: s.hoverId,
          drop: s.drop,
          themeName: s.theme,
          background: s.background,
          grid: s.grid,
          viewW: w,
          viewH: h,
          rev,
        }),
      };
    };

    let firstResize = true;
    const ro = new ResizeObserver(() => {
      const rect = canvas.parentElement!.getBoundingClientRect();
      const old = sizeRef.current;
      const nw = rect.width;
      const nh = rect.height;
      // Keep the map visually anchored to the WINDOW when the canvas area
      // resizes (Inspector/panel toggle, sidebar toggle, window resize). The
      // canvas can grow or shrink on EITHER side — right panel on the right,
      // sidebar on the left — so the displacement of the canvas CENTER is
      // what must be compensated, not the width delta alone. The old width-
      // only compensation panned the wrong way when the sidebar toggled
      // (the map jumped by the full sidebar width). The first observation is
      // skipped (sizeRef still holds the 1200x800 default).
      if (!firstResize && old.w > 0 && old.h > 0 && nw > 0 && nh > 0) {
        const dCx = rect.left - old.left + (nw - old.w) / 2;
        const dCy = rect.top - old.top + (nh - old.h) / 2;
        if (dCx !== 0 || dCy !== 0) store.panBy(-dCx, -dCy);
      }
      firstResize = false;
      sizeRef.current = { w: nw, h: nh, left: rect.left, top: rect.top };
      viewSize.w = nw;
      viewSize.h = nh;
      renderer.resize(canvas, nw, nh);
      // Paint NOW, not on the next frame. A resize clears the canvas, and a
      // ResizeObserver callback runs after layout but before the browser
      // paints, so a paint queued for the next frame left one blank (black)
      // frame on screen at every resize.
      paintNow(paint);
    });
    ro.observe(canvas.parentElement!);
    renderer.resize(canvas, sizeRef.current.w, sizeRef.current.h);
    schedule();
    // fit the map into view once layout settles after mount — but only if
    // the user hasn't already interacted with the canvas (a click/pan/zoom
    // before the timer fires must not be overridden by the startup fit).
    const fitTimer = setTimeout(() => {
      if (interactedRef.current) return;
      store.fitView(sizeRef.current.w, sizeRef.current.h);
    }, 150);

    setExportPngHandler(async () => {
      const s = store.getSnapshot();
      const rs: RenderState = {
        sheet: store.sheet,
        rev: store.revision,
        camera: s.camera,
        selection: new Set(),
        editingId: null,
        hoverId: null,
        drop: null,
        themeName: s.theme,
        background: s.background,
        viewW: sizeRef.current.w,
        viewH: sizeRef.current.h,
      };
      const title = store.doc.doc.title;
      const printer = new Renderer(document.createElement("canvas"));
      store.beginExport("Building PNG…");
      try {
        const out = await printer.exportPng({ ...rs, sheet: structuredClone(rs.sheet), rev: undefined }, false);
        const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, "image/png"));
        if (!blob) return void store.toast("Could not export the PNG");
        store.downloadBlob(blob, `${title.replace(/[^\w-]+/g, "_")}.png`);
        store.toast("Exported as PNG");
      } catch (e) {
        store.toast(`Could not export the PNG — ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        printer.dispose();
        store.endExport();
      }
    });

    // One topic as an image. No DOM rasteriser: the topic is already pixels on
    // this canvas, so the renderer redraws it into an offscreen surface of
    // exactly the node's size.
    setExportNodeImageHandler(async (nodeId, type) => {
      const renderer = rendererRef.current;
      if (!renderer) return;
      const node = store.doc.node(nodeId);
      if (!node) return;
      store.beginExport(type === "image/jpeg" ? "Building JPEG…" : "Building PNG…");
      try {
        const snap = store.getSnapshot();
        const blob = await renderer.renderNodeImage(currentRenderState(), nodeId, {
          scale: 2,
          type,
          background: type === "image/jpeg" ? (snap.background ?? THEMES[snap.theme].background) : null,
        });
        if (!blob) {
          store.toast("Could not render that topic");
          return;
        }
        const stem = (node.title.trim() || "topic").replace(/[^\w-]+/g, "_").slice(0, 60);
        store.downloadBlob(blob, `${stem}.${type === "image/jpeg" ? "jpg" : "png"}`);
        store.toast(`Topic exported as ${type === "image/jpeg" ? "JPEG" : "PNG"}`);
      } finally {
        store.endExport();
      }
    });

    setExportSvgHandler(async () => {
      const s = store.getSnapshot();
      const rs: RenderState = {
        sheet: store.sheet,
        rev: store.revision,
        camera: s.camera,
        selection: new Set(),
        editingId: null,
        hoverId: null,
        drop: null,
        themeName: s.theme,
        viewW: sizeRef.current.w,
        viewH: sizeRef.current.h,
      };
      store.beginExport("Building SVG…");
      try {
        const out = await sheetToSvg(store.sheet, {
          measurer: createCanvasTextMeasurer(),
          colorOf: (id) => renderer.nodeColors(rs, id),
          linkColorOf: (id) => renderer.branchColorOf(rs, id),
          borderOf: (id) => renderer.nodeBorder(rs, id),
          relColorOf: (relId) => renderer.relationshipColorOf(rs, relId),
          background: s.background ?? THEMES[s.theme].background,
          // The `small` level (256px), not `large` (1024px).
          //
          // An image is drawn at MAX_IMAGE_W = 240 units at most, so 256px is
          // the size it is actually shown at and 1024 was a sixteen-fold
          // oversample in pixels. Measured on a real export: 300 pictures at
          // `large` produced a 110MB file of which 103MB — 94% — was base64.
          // Zoom far in and an image goes soft; that is the honest trade for a
          // file that opens.
          imageDataUri: async (assetId) => {
            const meta = await getAssetStore().meta(assetId);
            const blob = await getAssetStore().get(assetId, "small");
            if (!blob) return null;
            const buf = new Uint8Array(await blob.arrayBuffer());
            let bin = "";
            for (let i = 0; i < buf.length; i += 0x8000) {
              bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
            }
            return `data:${meta?.mime ?? "image/png"};base64,${btoa(bin)}`;
          },
        });
        const blob = new Blob([out.svg], { type: "image/svg+xml" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${store.doc.doc.title.replace(/[\\/:*?"<>|]+/g, " ").trim() || "map"}.svg`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        // The size is in the toast because on a picture-heavy map the images
        // ARE the file, and that is invisible until someone tries to open it.
        const mb = (n: number): string => (n / 1048576).toFixed(1);
        const imgPart = out.images > 0 ? `, ${out.images} images (${mb(out.imageBytes)}MB of ${mb(out.bytes)}MB)` : "";
        store.toast(
          `Exported SVG — ${out.nodes} topics${imgPart}` +
            (out.imagesMissing > 0 ? ` — ${out.imagesMissing} unreadable` : "")
        );
      } catch (e) {
        store.toast(`SVG export failed — ${String(e)}`);
      } finally {
        store.endExport();
      }
    });

    setExportHtmlHandler(async () => {
      const s = store.getSnapshot();
      store.beginExport("Building viewer…");
      try {
        const out = await sheetToHtmlViewer(store.sheet, {
          title: store.doc.doc.title,
          theme: s.theme,
          background: s.background ?? THEMES[s.theme].background,
          // `small` (256px), not `large` (1024px). Choosing `large` for the
          // sharpness it allows when zoomed deep in cost 103MB of a 109MB
          // export — 94% of the file, the same proportion and the same mistake
          // the SVG export had made one commit earlier. An image is drawn at
          // 240 units at most, so 256 is its size at 1:1; zoom far past that
          // and it softens, which is the trade for a file that opens.
          imageDataUri: async (assetId) => {
            const meta = await getAssetStore().meta(assetId);
            const blob = await getAssetStore().get(assetId, "small");
            if (!blob) return null;
            const buf = new Uint8Array(await blob.arrayBuffer());
            let bin = "";
            for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
            return `data:${meta?.mime ?? "image/png"};base64,${btoa(bin)}`;
          },
        });
        const blob = new Blob([out.html], { type: "text/html" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${store.doc.doc.title.replace(/[\/:*?"<>|]+/g, " ").trim() || "map"}.html`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        const mb = (n: number): string => (n / 1048576).toFixed(1);
        store.toast(
          `Viewer — ${out.nodes} topics, ${out.images} images, ${mb(out.bytes)}MB` +
            (out.imagesMissing > 0 ? ` — ${out.imagesMissing} unreadable` : "")
        );
      } catch (e) {
        store.toast(`Viewer export failed — ${String(e)}`);
      } finally {
        store.endExport();
      }
    });

    setExportPdfHandler(async (mode = "print") => {
      store.commitEdit();
      const s = store.getSnapshot();
      const rs: RenderState = {
        sheet: store.sheet,
        rev: store.revision,
        camera: s.camera,
        selection: new Set(),
        editingId: null,
        hoverId: null,
        drop: null,
        themeName: s.theme,
        viewW: sizeRef.current.w,
        viewH: sizeRef.current.h,
      };
      store.beginExport("Building PDF…");
      try {
        const out = await editorMapToPdf(rs, {
          layout:mode,
          assetStore: getAssetStore(),
        });
        const url = URL.createObjectURL(out.blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${store.doc.doc.title.replace(/[\\/:*?"<>|]+/g, " ").trim() || "map"}${mode === "phone" ? "-phone" : ""}.pdf`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        store.toast(`PDF: ${out.pages} pages, vector text and shapes, ${(out.bytes/1048576).toFixed(1)} MB`);
      } catch (e) {
        store.toast(`PDF export failed — ${String(e)}`);
      } finally {
        store.endExport();
      }
    });

    const unsub = store.subscribe(schedule);
    const uninstallTrace = installTrace();
    const rnodeGlobal = (window as unknown as { __rnode?: Record<string, unknown> }).__rnode;
    if (rnodeGlobal) {
      rnodeGlobal.profileFrame = (scale?: number) => {
        const s = store.getSnapshot();
        const page = store.sheet.nodes[store.sheet.rootNodeId];
        const mid = page && page.style.freeform
          ? { x: page.position.x + (page.style.width ?? 0) / 2, y: page.position.y + (page.style.height ?? 0) / 2 }
          : { x: s.camera.x, y: s.camera.y };
        const cam = scale !== undefined ? { x: mid.x, y: mid.y, scale } : s.camera;
        return renderer.profileFrame({
          sheet: store.sheet,
          rev: store.revision,
          camera: cam,
          selection: new Set(s.selection),
          editingId: s.editingId,
          hoverId: s.hoverId,
          drop: s.drop,
          themeName: s.theme,
          background: s.background,
          grid: s.grid,
          viewW: sizeRef.current.w,
          viewH: sizeRef.current.h,
        });
      };
    }

    // wheel must be non-passive to preventDefault
    const onWheel = (e: WheelEvent): void => {
      // ALWAYS swallow the event, whatever we then decide to do with it.
      // While editing, the pointer sits over the Lexical overlay — a sibling
      // div, not the canvas — so a listener bound to the canvas never saw the
      // event at all: the browser handled it instead and ctrl+wheel zoomed the
      // whole page. Hence binding to the wrapper, which contains both.
      // Wheel is NOT blocked while editing: the overlay's position is derived
      // from the store camera on every render (see editStyle below), so a
      // pan/zoom here keeps the overlay glued to the node.
      e.preventDefault();
      interactedRef.current = true;
      const { w, h } = sizeRef.current;
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const zoom = e.ctrlKey || e.metaKey;
      if (zoom) {
        // Wheel-up zooms in (deltaY < 0). Flipped alongside pan so ctrl+scroll
        // stays coherent for users with inverted/natural-scroll deltas.
        trace.applied("wheel:zoom", { deltaY: Math.round(e.deltaY) });
        wheelZoomRef.current = true;
        if (wheelZoomTimerRef.current !== null) window.clearTimeout(wheelZoomTimerRef.current);
        wheelZoomTimerRef.current = window.setTimeout(() => {
          wheelZoomTimerRef.current = null;
          wheelZoomRef.current = false;
          lastSceneKeyRef.current = "";
          schedule();
        }, 120);
        store.zoomAt(sx, sy, wheelZoomFactor(e.deltaY, e.deltaMode), w, h);
      } else {
        // Scroll down → map content moves up (document-style pan). The sign is
        // flipped from the raw delta so the direction matches the OS-scroll
        // convention instead of appearing inverted.
        trace.applied("wheel:pan", { deltaX: Math.round(e.deltaX), deltaY: Math.round(e.deltaY) });
        store.panBy(-e.deltaX, -e.deltaY);
      }
    };
    const wheelTarget = canvas.parentElement ?? canvas;
    wheelTarget.addEventListener("wheel", onWheel as EventListener, { passive: false });

    return () => {
      clearTimeout(fitTimer);
      if (wheelZoomTimerRef.current !== null) window.clearTimeout(wheelZoomTimerRef.current);
      ro.disconnect();
      unsub();
      unsubFlags();
      store.onBeforeCollapse = null;
      wheelTarget.removeEventListener("wheel", onWheel as EventListener);
      uninstallTrace();
      setExportPngHandler(null);
      setExportSvgHandler(null);
      setExportPdfHandler(null);
      setExportHtmlHandler(null);
      clearExternalGhost(); // revoke a pending objectURL on unmount
    };
  }, [store, schedule]);

  // re-paint when state changes (camera, selection, edits, layout…)
  useEffect(() => {
    schedule();
    force((n) => n + 1);
  }, [state, schedule]);

  // Ctrl+V of an image copied as a FILE. The keydown path reads the async
  // clipboard, which does not expose file copies at all (they arrive as an
  // item with no mime type), so the picture is only reachable here, on the
  // event's DataTransfer — the same place the drag & drop path reads it from.
  // The native event cancels the async fallback, so one gesture inserts once.
  // Standard HTML also carries internal node/image snapshots.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent): void => {
      if (store.getSnapshot().editingId) return; // the overlay owns its own paste
      if ((e.target as HTMLElement | null)?.closest?.("input,textarea,[contenteditable='true']")) return;
      if (!e.clipboardData) return;
      e.preventDefault();
      store.cancelPendingPaste();
      const data = e.clipboardData;
      const payload = data.getData("text/rnode") || topicClipboardFromHtml(data.getData("text/html"));
      const files = imageFiles(data.files);
      if (payload) void store.paste(undefined, payload);
      else if (files.length) void store.pasteImageFiles(files);
      else void store.paste(undefined, data.getData("text/plain") || undefined);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [store]);

  // -------------------------------------------------------------------------
  // Pointer handling
  // -------------------------------------------------------------------------

  const localPoint = (e: RPointerEvent): { x: number; y: number } => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  /** The canvas whose writing area is under a world point, or null. Its title
   *  band stays out, so a canvas can still be dragged in pen mode. */
  const inkCanvasAt = (wx: number, wy: number): string | null => {
    const renderer = rendererRef.current!;
    const rs = currentRenderState();
    // A mark may start just off a topic: a ring round a word at its edge does.
    const off = 10 / store.getSnapshot().camera.scale;
    let hit = renderer.hitTest(rs, wx, wy);
    for (const [dx, dy] of [[off, 0], [-off, 0], [0, off], [0, -off]]) {
      if (hit) break;
      const near = renderer.hitTest(rs, wx + dx, wy + dy);
      if (near && canInkTopic(store.sheet, near)) hit = near;
    }
    if (!hit) return null;
    if (canInkTopic(store.sheet, hit)) return hit;
    const canvasId = store.doc.node(hit)?.style.freeform ? hit : freeformOwner(store.sheet, hit);
    const rect = canvasId ? renderer.nodeWorldRect(rs, canvasId) : null;
    return canvasId && rect && wy >= rect.y + FREEFORM_HEADER ? canvasId : null;
  };

  const writeAt = (g: CanvasGesture & { kind: "ink-stroke" }, wx: number, wy: number): void => {
    // Anywhere: past an edge, the canvas grows on that side when the pen lifts.
    const x = wx - g.originX;
    const y = wy - g.originY;
    appendInkSample(g.stroke.path, x, y, 0.6 / store.getSnapshot().camera.scale);
  };

  const eraseAt = (g: CanvasGesture & { kind: "ink-erase" }, wx: number, wy: number): void => {
    const canvas = store.doc.node(g.canvasId);
    if (!canvas) return;
    const tolerance = 5 / store.getSnapshot().camera.scale;
    for (const stroke of inkStrokes(canvas.style)) {
      if (!g.erased.has(stroke) && inkStrokeHit(stroke, wx - g.originX, wy - g.originY, tolerance)) g.erased.add(stroke);
    }
  };

  /**
   * A dragged item's top-left corner on the canvas grid (10 px, draw.io's),
   * measured from the canvas's own corner. Alt places it freely.
   */
  const snapInCanvas = (canvasId: string | null, wx: number, wy: number, alt: boolean): { x: number; y: number } => {
    const canvas = canvasId ? store.doc.node(canvasId) : null;
    if (alt || !canvas?.style.freeform) return { x: wx, y: wy };
    const o = canvas.position;
    return { x: o.x + Math.round((wx - o.x) / GRID) * GRID, y: o.y + Math.round((wy - o.y) / GRID) * GRID };
  };

  /** The corner/edge/rotation handle of a selected canvas or item under a world point, if any. */
  const canvasCornerAt = (wx: number, wy: number): { id: string; corner: ResizeHandle; item: boolean; rotate?: boolean } | null => {
    const s = store.getSnapshot();
    if (s.editingId) return null;
    const renderer = rendererRef.current!;
    const rs = currentRenderState();
    const reach = 12 / s.camera.scale;
    // Canvas corners, and the handles of selected items inside a canvas.
    for (const id of s.selection) {
      const n = store.doc.node(id);
      if (isDiagramPage(store.sheet, id)) continue; // the paper has no handles
      const item = !!n && !n.style.freeform && !!freeformOwner(store.sheet, id) && !n.style.chartNote;
      const r = n?.style.freeform || item ? renderer.nodeWorldRect(rs, id) : null;
      if (!r) continue;
      let lx = wx, ly = wy;
      if (item && n?.style.rotation) {
        const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
        const rad = (-n.style.rotation * Math.PI) / 180;
        const cos = Math.cos(rad), sin = Math.sin(rad);
        const dx = wx - cx, dy = wy - cy;
        lx = cx + dx * cos - dy * sin;
        ly = cy + dx * sin + dy * cos;
      }
      if (item && n && isFreeTransform(store.sheet, n)) {
        const rotY = r.y - ROTATE_STEM / s.camera.scale;
        if (Math.hypot(lx - (r.x + r.w / 2), ly - rotY) < reach) return { id, item: true, corner: "n", rotate: true };
        const mx = r.x + r.w / 2, my = r.y + r.h / 2;
        const handles: [ResizeHandle, number, number][] = [
          ["nw", r.x, r.y], ["n", mx, r.y], ["ne", r.x + r.w, r.y],
          ["w", r.x, my], ["e", r.x + r.w, my],
          ["sw", r.x, r.y + r.h], ["s", mx, r.y + r.h], ["se", r.x + r.w, r.y + r.h],
        ];
        for (const [hnd, hx, hy] of handles) {
          if (Math.abs(lx - hx) < reach && Math.abs(ly - hy) < reach) return { id, item: true, corner: hnd };
        }
        continue;
      }
      const west = Math.abs(lx - r.x) < reach, east = Math.abs(lx - r.x - r.w) < reach;
      const north = Math.abs(ly - r.y) < reach, south = Math.abs(ly - r.y - r.h) < reach;
      if ((west || east) && (north || south)) return { id, item, corner: `${north ? "n" : "s"}${west ? "w" : "e"}` as ResizeHandle };
    }
    return null;
  };

  /**
   * Free transform of a mind-map topic: with Ctrl held, any corner or edge of
   * a selected topic's box is a handle (canvas items have their own drawn
   * handles, see canvasCornerAt).
   */
  const topicTransformAt = (wx: number, wy: number): { id: string; corner: ResizeHandle; rotate?: boolean } | null => {
    const s = store.getSnapshot();
    if (s.editingId || s.relFrom) return null;
    const renderer = rendererRef.current;
    if (!renderer) return null;
    const rs = currentRenderState();
    const reach = 8 / s.camera.scale;
    for (const id of s.selection) {
      if (!store.canTopicTransform(id)) continue;
      const r = renderer.nodeWorldRect(rs, id);
      if (!r) continue;
      if (wx < r.x - reach || wx > r.x + r.w + reach || wy < r.y - reach || wy > r.y + r.h + reach) continue;
      const west = Math.abs(wx - r.x) < reach, east = Math.abs(wx - r.x - r.w) < reach;
      const north = Math.abs(wy - r.y) < reach, south = Math.abs(wy - r.y - r.h) < reach;
      const v = north ? "n" : south ? "s" : "";
      const h = west ? "w" : east ? "e" : "";
      if (v || h) return { id, corner: (v + h) as ResizeHandle };
    }
    return null;
  };

  /**
   * The selected relationship as the bend gesture would leave it with the
   * pointer at `world`. Bends snap to the grid (Alt: free); waypoints are
   * stored relative to their origin (the source's canvas).
   */
  const bentRelationship = (g: CanvasGesture & { kind: "rel-bend" }, world: { x: number; y: number }, free: boolean): Relationship | null => {
    const renderer = rendererRef.current!;
    const rs = currentRenderState();
    const rel = store.sheet.relationships.find((r) => r.id === g.relId);
    const a = rel && renderer.relEndWorldRect(rs, rel.fromId);
    const b = rel && renderer.relEndWorldRect(rs, rel.toId);
    if (!rel || !a || !b) return null;
    if (g.mode === "label") {
      const o = g.base[0];
      return { ...rel, labelOffset: { x: o.x + world.x - g.startWorldX, y: o.y + world.y - g.startWorldY } };
    }
    // On the canvas's own grid, the one its items snap to.
    const origin = renderer.relOrigin(rs, rel);
    const snap = (v: number, o: number): number => (free ? v : o + Math.round((v - o) / GRID) * GRID);
    const p = { x: snap(world.x, origin.x), y: snap(world.y, origin.y) };
    const rel0 = { ...rel, waypoints: g.base.length ? g.base.map((q) => ({ x: q.x - origin.x, y: q.y - origin.y })) : undefined };
    let wps: { x: number; y: number }[];
    let pin: Partial<Relationship> = {};
    if (g.mode === "segment") {
      // Slid on the route as it stood when the press began.
      const moved = dragElbowSegment(renderer.relRoute(rs, rel.waypoints?.length ? rel0 : rel, a, b), g.index, p, a, b);
      if (!moved) return null;
      wps = moved.waypoints;
      pin = { fromAnchor: moved.fromAnchor, toAnchor: moved.toAnchor };
    } else {
      wps = g.base.map((q) => ({ ...q }));
      if (g.mode === "insert") wps.splice(g.index, 0, p);
      else wps[g.index] = p;
      // An elbow line's corners are now fixed points: keep its ends where they are.
      if (rel.connector === "elbow") {
        const route = renderer.relRoute(rs, rel, a, b);
        pin = { fromAnchor: borderAnchor(a, route.start.tip), toAnchor: borderAnchor(b, route.end.tip) };
      }
    }
    return { ...rel, ...pin, waypoints: wps.map((q) => ({ x: q.x - origin.x, y: q.y - origin.y })) };
  };

  /** Marquee hits; a canvas-scoped box picks only that canvas's own items, wholly inside. */
  const marqueeIds = (scope: string | undefined, w0: { x: number; y: number }, w1: { x: number; y: number }): string[] => {
    const ids = rendererRef.current!.nodesInRect(currentRenderState(), w0.x, w0.y, w1.x, w1.y, !!scope);
    return scope ? ids.filter((id) => freeformOwner(store.sheet, id) === scope && !store.sheet.nodes[id]?.style.chartNote) : ids;
  };

  /**
   * Pressing on an item of a multi-selection inside one canvas grabs the whole
   * selection (draw.io). A release without a move narrows it to that item.
   */
  const startGroupDrag = (id: string, world: { x: number; y: number }, additive: boolean): boolean => {
    const sel = store.getSnapshot().selection;
    if (additive || sel.length < 2 || !sel.includes(id) || !store.freeformGroup(sel)) return false;
    gesture.to({ kind: "group-drag", nodeId: id, startWorldX: world.x, startWorldY: world.y }, "pointerdown");
    store.beginGroupDrag(sel);
    trace.applied("pointerdown:group-drag", { id, count: sel.length });
    return true;
  };

  const onPointerDown = (e: RPointerEvent): void => {
    interactedRef.current = true;
    if (e.pointerType === "touch") {
      try {
        canvasRef.current!.setPointerCapture(e.pointerId);
      } catch {
        /* capture unavailable */
      }
      const { x, y } = localPoint(e);
      touchRef.current.down(e.pointerId, x, y, e.clientX, e.clientY);
      return;
    }
    // Best-effort: capture keeps move/up events coming if the pointer leaves
    // the element mid-gesture. Untrusted/synthetic events have no active
    // pointer and throw here — never let that kill the handler.
    try {
      canvasRef.current!.setPointerCapture(e.pointerId);
    } catch {
      /* capture unavailable (e.g. synthetic event) */
    }
    // A press while another gesture is open means its release never arrived.
    cancelGesture("stale-on-pointerdown");
    const s = store.getSnapshot();
    const { x, y } = localPoint(e);
    const drag = dragRef.current;
    drag.startX = x;
    drag.startY = y;
    drag.lastX = x;
    drag.lastY = y;
    drag.moved = false;
    ghostRef.current = null; // no stale ghost between gestures
    marqueeSelRef.current = null; // no stale marquee preview between gestures

    // Panning is right-drag (or middle-drag / pan mode): left-click never
    // pans, it only selects or drags topics. Works while editing too — over
    // the canvas here, over the Lexical overlay via the wrapper handlers
    // (onWrapPointerDown), which capture the pointer because the overlay is a
    // sibling of the canvas and its events never reach this handler.
    if (e.button === 2 || e.button === 1 || s.mode === "pan") {
      gesture.to({ kind: "pan", over: "canvas" }, "pointerdown");
      trace.applied("pointerdown:pan", { button: e.button, mode: s.mode });
      return;
    }
    // A Wacom eraser end reports button 5. It always erases on a canvas; the
    // tip only writes in pen mode, so a pen still works as a mouse elsewhere.
    const eraserEnd = e.button === 5 || (e.buttons & 32) !== 0;
    if (e.button !== 0 && !eraserEnd) return trace.ignored("pointerdown", `button-${e.button}`);

    // What a click was ABOUT to disturb, sampled before anything mutates. A
    // gesture that changes none of this and still flickers is a painting bug,
    // not a state one — the distinction the trace could not make before.
    const wasEditing = s.editingId !== null;
    const selBefore = s.selection.length;

    const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
    const renderer = rendererRef.current!;
    const rs = currentRenderState();

    // A SELECTED picture's ring wins over the shape's corner handles: with no
    // text below it, the image's corner sits right on the shape's corner and
    // the shape used to steal the grab.
    const imgFirst = !s.relFrom && s.imageSel ? renderer.hitTestImageResize(rs, world.x, world.y) : null;
    const corner = s.relFrom || imgFirst ? null : canvasCornerAt(world.x, world.y);
    if (corner?.item && corner.rotate) {
      const r = renderer.nodeWorldRect(rs, corner.id)!;
      const cx = (r.x + r.w / 2 - s.camera.x) * s.camera.scale + sizeRef.current.w / 2;
      const cy = (r.y + r.h / 2 - s.camera.y) * s.camera.scale + sizeRef.current.h / 2;
      const startAngle = (Math.atan2(y - cy, x - cx) * 180) / Math.PI;
      gesture.to({ kind: "rotate-item", nodeId: corner.id, centerScreenX: cx, centerScreenY: cy, startAngle }, "pointerdown");
      store.beginItemRotate(corner.id);
      return;
    }
    if (corner?.item) {
      gesture.to({ kind: "resize-item", nodeId: corner.id, corner: corner.corner, startScreenX: x, startScreenY: y }, "pointerdown");
      store.beginItemResize(corner.id, corner.corner);
      trace.applied("pointerdown:item-resize", { id: corner.id, corner: corner.corner });
      return;
    }
    if (corner) {
      const c4 = corner.corner as "nw" | "ne" | "sw" | "se";
      gesture.to({ kind: "resize-freeform", nodeId: corner.id, corner: c4, startScreenX: x, startScreenY: y }, "pointerdown");
      store.beginCanvasResize(corner.id, c4);
      trace.applied("pointerdown:canvas-resize", { id: corner.id, corner: c4 });
      return;
    }
    const topicT = (e.ctrlKey || e.metaKey) && !imgFirst && !corner && e.button === 0 ? topicTransformAt(world.x, world.y) : null;
    if (topicT) {
      if (s.editingId) store.commitEdit();
      gesture.to({ kind: "transform-topic", nodeId: topicT.id, corner: topicT.corner, startScreenX: x, startScreenY: y }, "pointerdown");
      store.beginTopicTransform(topicT.id, topicT.corner);
      setResizeHover(false);
      trace.applied("pointerdown:topic-transform", { id: topicT.id, corner: topicT.corner });
      return;
    }
    if ((s.mode === "ink" || eraserEnd) && !s.relFrom) {
      const canvasId = inkCanvasAt(world.x, world.y);
      if (canvasId) {
        if (s.editingId) store.commitEdit();
        const o = inkOrigin(renderer.nodeWorldRect(currentRenderState(), canvasId)!, store.doc.node(canvasId)!, imageResolver(store.sheet));
        if (eraserEnd || s.ink.tool === "eraser") {
          const g: CanvasGesture & { kind: "ink-erase" } = { kind: "ink-erase", canvasId, originX: o.x, originY: o.y, erased: new Set() };
          gesture.to(g, "pointerdown");
          inkErasedRef.current = g.erased;
          eraseAt(g, world.x, world.y);
        } else {
          const stroke = s.ink.tool === "marker"
            ? { path: [] as number[], width: s.ink.markWidth, color: s.ink.markColor, mark: true }
            : { path: [] as number[], width: s.ink.width, ...(s.ink.color ? { color: s.ink.color } : {}) };
          const g: CanvasGesture & { kind: "ink-stroke" } = { kind: "ink-stroke", canvasId, originX: o.x, originY: o.y, stroke };
          gesture.to(g, "pointerdown");
          inkDraftRef.current = { canvasId, stroke };
          writeAt(g, world.x, world.y);
        }
        schedule();
        return;
      }
    }
    if (eraserEnd) return trace.ignored("pointerdown", "eraser outside a canvas");

    // Relationship editing (draw.io style), before anything else on the map:
    // the handles sit outside or on the border of a box and nothing else
    // claims those points. An end of the selected relationship is grabbed to
    // move it; a connection arrow of a selected freeform item starts a new one.
    if (!s.relFrom) {
      const end = renderer.hitTestRelEnd(rs, world.x, world.y);
      if (end && s.relSel) {
        gesture.to({ kind: "connect", grip: { kind: "end", relId: s.relSel, end } }, "pointerdown");
        trace.applied("pointerdown:rel-end", { id: s.relSel, end });
        return;
      }
      // On the label chip a handle must be hit squarely, so a bend sitting
      // under the label still leaves the rest of the chip to grab.
      const onLabel = !!s.relSel && renderer.hitTestRelLabel(rs, world.x, world.y);
      const bend = s.relSel ? renderer.hitTestBend(rs, world.x, world.y, onLabel ? 3 : undefined) : null;
      const relS = s.relSel ? store.sheet.relationships.find((r) => r.id === s.relSel) : undefined;
      if (relS && (bend || onLabel)) {
        const a = renderer.relEndWorldRect(rs, relS.fromId), b = renderer.relEndWorldRect(rs, relS.toId);
        if (a && b) {
          const elbow = relS.connector === "elbow";
          const base = !bend
            ? [relS.labelOffset ?? { x: 0, y: 0 }]
            : elbow
              ? innerPoints(renderer.relRoute(rs, relS, a, b))
              : worldWaypoints(relS, a, b, renderer.relOrigin(rs, relS));
          gesture.to({ kind: "rel-bend", relId: relS.id, mode: bend ? bend.kind : "label", index: bend?.index ?? 0, base, startWorldX: world.x, startWorldY: world.y }, "pointerdown");
          trace.applied("pointerdown:rel-bend", { id: relS.id, mode: bend ? bend.kind : "label", index: bend?.index ?? 0 });
          return;
        }
      }
      const con = s.editingId ? null : renderer.hitTestConnectHandle(rs, world.x, world.y);
      if (con) {
        gesture.to({ kind: "connect", grip: { kind: "new", fromId: con.id, fromAnchor: con.anchor } }, "pointerdown");
        trace.applied("pointerdown:connect", { id: con.id, anchor: `${con.anchor.x},${con.anchor.y}` });
        return;
      }
    }

    // Image resize (T14): grab the corner handle on the node's image. Same
    // precedence as the width handle — before the body hit test.
    const imgResizeHit = s.relFrom ? null : renderer.hitTestImageResize(rs, world.x, world.y);
    if (imgResizeHit) {
      const n = store.doc.node(imgResizeHit)!;
      // The picture whose handle was grabbed — the same pick as the renderer's
      // selectedImageRect: the selected slot, else the first present one. Not
      // always the TOP image: with only a side image and no imageWidth yet,
      // reading the top slot started the drag from width 0 and it jumped.
      const slotIds = [n.style[slotKey(s.imageSlot ?? "top")], n.style.image, n.style.imageBottom, n.style.imageLeft, n.style.imageRight];
      const grabbedId = slotIds.find((x): x is string => !!x);
      const att = grabbedId ? store.sheet.attachments.find((a) => a.id === grabbedId) : undefined;
      // Start from the DISPLAYED width: a stored imageWidth larger than what
      // a fixed shape shows made inward drags do nothing for hundreds of px.
      const rect = renderer.selectedImageWorldRect(rs, imgResizeHit);
      const startWidth = rect?.w ?? n.style.imageWidth ?? (att ? Math.min(att.w, MAX_IMAGE_W) : 0);
      // Which side of the ring was grabbed: the picture grows along THAT
      // edge's own axis, one world unit per unit of pointer travel (a corner
      // follows whichever axis moved more). Scaling by the distance from the
      // centre raced ahead of the pointer when the shape grew from its
      // top-left, and blew up on sideways wobble along a thin banner's edge.
      const grab = toItemAxes(renderer.nodeWorldRect(rs, imgResizeHit)!, n.style.rotation, world.x, world.y);
      const third = (lo: number, len: number, v: number): -1 | 0 | 1 => (v < lo + len / 3 ? -1 : v > lo + (2 * len) / 3 ? 1 : 0);
      let edgeX = rect ? third(rect.x, rect.w, grab.x) : 1;
      let edgeY = rect ? third(rect.y, rect.h, grab.y) : 1;
      if (edgeX === 0 && edgeY === 0) edgeX = 1;
      const aspect = rect && rect.h > 0 ? rect.w / rect.h : 1;
      gesture.to({ kind: "resize-image", nodeId: imgResizeHit, startWorldX: world.x, startWorldY: world.y, edgeX, edgeY, aspect, startWidth }, "pointerdown");
      store.beginImageResize(imgResizeHit);
      // Keep the picture selected (its ring) while it is being resized.
      if (!(s.selection.length === 1 && s.selection[0] === imgResizeHit)) store.select(imgResizeHit, { additive: false });
      setResizeHover(false);
      trace.applied("pointerdown:image-resize", { id: imgResizeHit, wasEditing });
      return;
    }

    // Xmind-style width resize: grab the handle on the selected node's edge.
    // Checked BEFORE the body hit test so the handle wins on the edge line
    // (skipped while a relationship target is being picked).
    // A selected chart's grow sliders: right of the box (columns) and below it
    // (rows). They sit OUTSIDE the box, so nothing else claims the point. The
    // change happens on release: a click adds one, a drag outward adds, a
    // drag inward removes (see onPointerUp).
    const growHit = s.relFrom ? null : renderer.hitTestChartGrow(rs, world.x, world.y);
    const growBox = growHit ? renderer.placedNode(rs, growHit.id) : null;
    const shape = growHit ? store.chartShape(growHit.id) : null;
    if (growHit && growBox && shape) {
      const pitch = chartGrowPitch(growBox);
      gesture.to(
        {
          kind: "chart-grow",
          id: growHit.id,
          grow: growHit.grow,
          startWorld: growHit.grow === "col" ? world.x : world.y,
          pitch: growHit.grow === "col" ? pitch.col : pitch.row,
          current: growHit.grow === "col" ? shape.cols : shape.rows,
        },
        "pointerdown"
      );
      trace.applied("pointerdown:chart-grow", { id: growHit.id, grow: growHit.grow, wasEditing });
      return;
    }

    const resizeHit = s.relFrom ? null : renderer.hitTestResize(rs, world.x, world.y);
    if (resizeHit) {
      const rect = renderer.nodeWorldRect(rs, resizeHit.id)!;
      const n = store.doc.node(resizeHit.id)!;
      gesture.to(
        {
          kind: "resize-topic",
          nodeId: resizeHit.id,
          side: resizeHit.side,
          startWorldX: world.x,
          startWorldY: world.y,
          startWidth: n.style.width ?? Math.max(minTopicWidth(n.style), rect.w - shapeWidthAllowance(n)),
          startX: rect.x,
        },
        "pointerdown"
      );
      store.beginResize(resizeHit.id);
      store.select(resizeHit.id, { additive: false });
      setResizeHover(false);
      trace.applied("pointerdown:resize", { id: resizeHit.id, side: resizeHit.side, wasEditing });
      return;
    }

    // A picture on a topic's border: outside the box, so nothing else claims
    // the point. Its corner resizes it, the rest slides it along the border.
    if (!s.relFrom && s.sideSel && renderer.hitTestSideResize(rs, world.x, world.y)) {
      const r = renderer.sideImageRect(rs, s.sideSel.nodeId, s.sideSel.index)!;
      gesture.to({
        kind: "resize-side-image", nodeId: s.sideSel.nodeId, index: s.sideSel.index, startWorldX: world.x, startWorldY: world.y,
        startWidth: r.w, aspect: r.w / r.h, signX: r.item.side === "left" ? -1 : 1, signY: r.item.side === "top" ? -1 : 1,
      }, "pointerdown");
      store.beginImageResize(s.sideSel.nodeId);
      trace.applied("pointerdown:side-image-resize", { id: s.sideSel.nodeId, index: s.sideSel.index });
      return;
    }
    const sideHit = s.relFrom ? null : renderer.hitTestSideImage(rs, world.x, world.y);
    if (sideHit) {
      const r = sideHit.rect;
      store.selectSideImage(sideHit.nodeId, sideHit.index);
      gesture.to({
        kind: "slide-side-image", nodeId: sideHit.nodeId, index: sideHit.index, imageId: r.item.id,
        grabX: world.x - r.x - r.w / 2, grabY: world.y - r.y - r.h / 2, w: r.w, h: r.h, on: { nodeId: sideHit.nodeId, side: r.item.side },
      }, "pointerdown");
      store.beginSideImageDrag(sideHit.nodeId, sideHit.index);
      trace.applied("pointerdown:side-image", { id: sideHit.nodeId, index: sideHit.index });
      return;
    }

    // Image body hit (before the node body hit test): the image inside a
    // node is a selectable target of its own — a click selects it, a drag
    // moves it onto another node. Skipped while picking a relationship
    // target, like the resize handles. The exact SLOT is remembered so the
    // move removes the right one and the ring marks the right one.
    // Gallery cell hit (T25), before the slot and body tests: a cell lives
    // INSIDE its topic's box, so the most specific target has to be asked
    // first or the topic answers for it. A drag moves the picture to another
    // tier or to another place in this one; a plain click selects the CELL,
    // which is what Delete and the arrow keys then act on.
    const cellHit = s.relFrom ? null : renderer.hitTestGalleryCell(rs, world.x, world.y);
    const tile = cellHit ? tileEdgeAt(world.x, world.y) : null;
    if (cellHit && tile) {
      store.selectGalleryCell(cellHit.nodeId, cellHit.index);
      const items = store.doc.node(cellHit.nodeId)!.style.gallery!.items;
      gesture.to({ kind: "resize-tile", nodeId: cellHit.nodeId, index: cellHit.index, items, ex: tile.ex, ey: tile.ey, startX: tile.x, startY: tile.y }, "pointerdown");
      store.beginImageResize(cellHit.nodeId);
      trace.applied("pointerdown:resize-tile", { id: cellHit.nodeId, index: cellHit.index, ex: tile.ex, ey: tile.ey });
      return;
    }
    if (cellHit) {
      gesture.to({ kind: "move-cell", from: { nodeId: cellHit.nodeId, index: cellHit.index }, to: null }, "pointerdown");
      // The picture and its caption band are one target: hitting either
      // selects the cell, and dragging from either drags the card. Focus
      // stays on the canvas — reaching the caption's field is what the
      // DOUBLE click does (see onDblClick), because Delete and the arrow keys
      // now act on the selected cell and a focused text field swallows both.
      store.selectGalleryCell(cellHit.nodeId, cellHit.index);
      trace.applied("pointerdown:gallery-cell", { id: cellHit.nodeId, index: cellHit.index, part: cellHit.part, wasEditing });
      return;
    }

    const imgHit = s.relFrom ? null : renderer.hitTestImageSlot(rs, world.x, world.y);
    if (imgHit && freeformOwner(store.sheet, imgHit.nodeId)) {
      if (startGroupDrag(imgHit.nodeId, world, e.shiftKey || e.ctrlKey || e.metaKey)) return;
      const rect = renderer.nodeWorldRect(rs, imgHit.nodeId)!;
      gesture.to({ kind: "node-drag", nodeId: imgHit.nodeId, grabOffsetX: world.x - rect.x, grabOffsetY: world.y - rect.y }, "pointerdown");
      store.selectImage(imgHit.nodeId, imgHit.slot);
      store.beginNodeDrag(imgHit.nodeId);
      return;
    }
    if (imgHit) {
      store.selectImage(imgHit.nodeId, imgHit.slot);
      gesture.to({ kind: "move-image", nodeId: imgHit.nodeId, slot: imgHit.slot, dropSlot: "top" }, "pointerdown");
      trace.applied("pointerdown:image", {
        id: imgHit.nodeId,
        slot: imgHit.slot,
        reselect: s.imageSel === imgHit.nodeId && s.imageSlot === imgHit.slot,
        wasEditing,
      });
      return;
    }

    const hit = renderer.hitTest(rs, world.x, world.y);

    if (s.relFrom) {
      const grpTarget = (!hit || store.doc.node(hit)?.style.freeform)
        ? renderer.hitTestGroup(rs, world.x, world.y, { includeInterior: true })
        : null;
      const target = grpTarget ?? hit;
      if (target) {
        store.createRelationship(s.relFrom, target);
        store.clearRelFrom();
        trace.applied("pointerdown:rel-target", { from: s.relFrom, to: target });
      } else {
        store.clearRelFrom();
        trace.ignored("pointerdown:rel-target", "dropped on empty canvas", { from: s.relFrom });
      }
      return;
    }

    const startBoundaryDrag = (): boolean => {
      const tabGrp = renderer.hitTestGroupTab(rs, world.x, world.y);
      if (!tabGrp) return false;
      store.selectGroup(tabGrp);
      if (store.beginBoundaryDrag(tabGrp)) {
        gesture.to({ kind: "boundary-drag", groupId: tabGrp, startWorldX: world.x, startWorldY: world.y }, "pointerdown");
      }
      trace.applied("pointerdown:group-tab", { id: tabGrp, wasEditing });
      return true;
    };

    if (hit && store.doc.node(hit)?.style.freeform) {
      const rel = renderer.hitTestRelationship(rs, world.x, world.y);
      if (rel) {
        store.selectRelationship(rel);
        trace.applied("pointerdown:relationship", { id: rel, insideFreeform: true });
        return;
      }
      if (startBoundaryDrag()) return;
      const grpId = renderer.hitTestGroup(rs, world.x, world.y);
      if (grpId) {
        store.selectGroup(grpId);
        trace.applied("pointerdown:group", { id: grpId, reselect: s.groupSel === grpId, wasEditing });
        return;
      }
      // Below the title band, the canvas's empty area draws a selection box
      // over its items (draw.io); the title band still moves the canvas. A
      // click without a drag selects the canvas, as before.
      const rect = renderer.nodeWorldRect(rs, hit);
      // A diagram's page is all body: no title band, and it is never the
      // selection itself (a click on empty paper clears the selection).
      const page = isDiagramPage(store.sheet, hit);
      if (rect && (page || world.y >= rect.y + FREEFORM_HEADER)) {
        const keepsSelection = e.shiftKey || e.ctrlKey || e.metaKey;
        if (!keepsSelection) {
          if (page) store.clearSelection();
          else store.select(hit, { additive: false });
        }
        trace.applied("pointerdown:freeform-marquee", { id: hit, keepsSelection, wasEditing });
        gesture.to({ kind: "marquee", anchorX: x, anchorY: y, active: false, scope: hit }, "pointerdown");
        return;
      }
    }
    if (hit && startGroupDrag(hit, world, e.shiftKey || e.ctrlKey || e.metaKey)) return;
    if (hit) {
      const rect = renderer.nodeWorldRect(rs, hit);
      const additive = e.shiftKey || e.ctrlKey || e.metaKey;
      // `reselect` is the one that answers the flicker question: clicking a
      // topic that is ALREADY the whole selection changes no state at all, so
      // anything visible there comes from painting, not from a reflow.
      trace.applied("pointerdown:node", {
        id: hit,
        additive,
        reselect: !additive && selBefore === 1 && s.selection[0] === hit,
        wasEditing,
        commits: wasEditing && s.editingId !== hit,
      });
      store.select(hit, { additive });
      // A chart slot's note hangs off its slot; the layout owns its place.
      if (store.sheet.nodes[hit]?.style.chartNote) return void trace.ignored("drag:start", "chart note follows its slot", { id: hit });
      gesture.to({ kind: "node-drag", nodeId: hit, grabOffsetX: rect ? world.x - rect.x : 0, grabOffsetY: rect ? world.y - rect.y : 0 }, "pointerdown");
      // Capture the pre-drag position: the final op's `prev` must be this,
      // so undo restores the exact pre-drag state (see commitNodeDrag).
      store.beginNodeDrag(hit);
    } else {
      // Overlay objects first: a relationship line, a group box, a summary
      // brace/label — then, on plain empty canvas, begin a marquee box.
      const relId = renderer.hitTestRelationship(rs, world.x, world.y);
      if (relId) {
        store.selectRelationship(relId);
        trace.applied("pointerdown:relationship", { id: relId, reselect: s.relSel === relId, wasEditing });
        return;
      }
      if (startBoundaryDrag()) return;
      const grpId = renderer.hitTestGroup(rs, world.x, world.y);
      if (grpId) {
        store.selectGroup(grpId);
        trace.applied("pointerdown:group", { id: grpId, reselect: s.groupSel === grpId, wasEditing });
        return;
      }
      const sumId = renderer.hitTestSummary(rs, world.x, world.y);
      if (sumId) {
        store.selectSummary(sumId);
        trace.applied("pointerdown:summary", { id: sumId, reselect: s.summarySel === sumId, wasEditing });
        return;
      }
      // A plain click on empty canvas clears the selection; with Shift held
      // the current selection is kept so the marquee can extend it.
      const keepsSelection = e.shiftKey || e.ctrlKey || e.metaKey;
      // cleared: 0 with wasEditing false means this click changed NOTHING.
      trace.applied("pointerdown:empty", { cleared: keepsSelection ? 0 : selBefore, wasEditing });
      if (!keepsSelection) store.clearSelection();
      gesture.to({ kind: "marquee", anchorX: x, anchorY: y, active: false }, "pointerdown");
    }
  };

  const onPointerMove = (e: RPointerEvent): void => {
    if (e.pointerType === "touch") {
      const { x, y } = localPoint(e);
      touchRef.current.move(e.pointerId, x, y);
      return;
    }
    const s0 = store.getSnapshot();
    const drag = dragRef.current;
    const { x, y } = localPoint(e);
    // Where Ctrl+V puts a picture: under the pointer (kept in screen space,
    // so a zoom or pan before the paste still lands under it).
    store.setPointerScreen({ x, y, w: sizeRef.current.w, h: sizeRef.current.h });
    const dx = x - drag.lastX;
    const dy = y - drag.lastY;
    drag.lastX = x;
    drag.lastY = y;
    const gs = gesture.state;

    if (gs.kind === "ink-stroke" || gs.kind === "ink-erase") {
      // A tablet samples faster than the display: the browser folds the extra
      // points into this event, and handwriting needs every one of them.
      const coalesced = e.nativeEvent.getCoalescedEvents?.() ?? [];
      const rect = canvasRef.current!.getBoundingClientRect();
      const { camera } = store.getSnapshot();
      for (const ev of coalesced.length > 0 ? coalesced : [e.nativeEvent]) {
        const world = screenToWorld(camera, sizeRef.current.w, sizeRef.current.h, ev.clientX - rect.left, ev.clientY - rect.top);
        if (gs.kind === "ink-stroke") writeAt(gs, world.x, world.y);
        else eraseAt(gs, world.x, world.y);
      }
      schedule();
      return;
    }

    // A relationship in hand: the free end follows the pointer, or snaps to
    // the topic under it (an anchor on its border, or floating in its middle).
    if (gs.kind === "connect") {
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < 4) return;
      drag.moved = true;
      const s = store.getSnapshot();
      const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const renderer = rendererRef.current!;
      const rs = currentRenderState();
      const c = gs.grip;
      const base: Relationship | undefined =
        c.kind === "new"
          ? { id: "draft", fromId: c.fromId, toId: "", fromAnchor: c.fromAnchor, ...NEW_ARROW }
          : store.sheet.relationships.find((r) => r.id === c.relId);
      if (!base) return;
      const fixed = c.kind === "new" ? c.fromId : c.end === "to" ? base.fromId : base.toId;
      // A freeform board is the surface, not something to link to; the end
      // that stays put cannot be the other end too. A group border/tab wins
      // over items near it; inside a group, items win over the group interior.
      const groupBorder = renderer.hitTestGroup(rs, world.x, world.y);
      const nodeTarget = renderer.hitTest(rs, world.x, world.y, (id) => id === fixed || !!store.doc.node(id)?.style.freeform);
      const groupInterior = renderer.hitTestGroup(rs, world.x, world.y, { includeInterior: true });
      const target = (groupBorder && groupBorder !== fixed) ? groupBorder : nodeTarget ?? (groupInterior && groupInterior !== fixed ? groupInterior : null);
      const rect = target ? renderer.relEndWorldRect(rs, target) : null;
      const anchor = rect ? anchorAt(rect, world, 8 / s.camera.scale) : undefined;
      const moving = c.kind === "new" || c.end === "to" ? "to" : "from";
      const rel: Relationship =
        moving === "to" ? { ...base, toId: target ?? "", toAnchor: anchor } : { ...base, fromId: target ?? "", fromAnchor: anchor };
      relDraftRef.current = { rel, pointer: world, replaces: c.kind === "end" ? c.relId : undefined, target };
      schedule();
      return;
    }
    if (gs.kind === "rel-bend") {
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < 4) return;
      drag.moved = true;
      const s = store.getSnapshot();
      const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const rel = bentRelationship(gs, world, e.altKey);
      if (rel) relDraftRef.current = { rel, pointer: world, replaces: rel.id, target: null };
      schedule();
      return;
    }
    if (gs.kind === "chart-grow") {
      const g = gs;
      const s = store.getSnapshot();
      const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const dist = (g.grow === "col" ? world.x : world.y) - g.startWorld;
      if (!drag.moved && Math.abs(dist) * s.camera.scale < 4) return;
      drag.moved = true;
      chartGrowRef.current = { id: g.id, grow: g.grow, offset: dist, delta: chartGrowDelta(dist, g.pitch, g.current) };
      schedule();
      return;
    }

    if (gs.kind === "resize-image") {
      const s = store.getSnapshot();
      const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      // Outward from the grabbed edge grows, inward shrinks, in x AND y (it
      // used to read dx only: left edges ran backwards).
      const by = toItemVector(store.doc.node(gs.nodeId)?.style.rotation, world.x - gs.startWorldX, world.y - gs.startWorldY);
      const byX = gs.edgeX * by.x;
      const byY = gs.edgeY * by.y * gs.aspect;
      const grow = gs.edgeX && gs.edgeY ? (Math.abs(byX) >= Math.abs(byY) ? byX : byY) : gs.edgeX ? byX : byY;
      store.setImageResizeDraft(gs.nodeId, gs.startWidth + grow);
      drag.moved = true;
      return;
    }
    if (gs.kind === "rotate-item") {
      const angle = (Math.atan2(y - gs.centerScreenY, x - gs.centerScreenX) * 180) / Math.PI;
      store.setItemRotateDraft(angle - gs.startAngle, e.shiftKey);
      drag.moved = true;
      return;
    }
    if (gs.kind === "resize-item") {
      const scale = store.getSnapshot().camera.scale;
      let dx = (x - gs.startScreenX) / scale;
      let dy = (y - gs.startScreenY) / scale;
      const rot = store.doc.node(gs.nodeId)?.style.rotation;
      if (rot) {
        const rad = (-rot * Math.PI) / 180;
        const cos = Math.cos(rad), sin = Math.sin(rad);
        const rdx = dx * cos - dy * sin, rdy = dx * sin + dy * cos;
        dx = rdx; dy = rdy;
      }
      store.setItemResizeDraft(dx, dy, e.shiftKey, e.altKey ? 0 : GRID, e.ctrlKey || e.metaKey);
      drag.moved = true;
      return;
    }
    if (gs.kind === "transform-topic") {
      const scale = store.getSnapshot().camera.scale;
      store.setTopicTransformDraft((x - gs.startScreenX) / scale, (y - gs.startScreenY) / scale, e.shiftKey);
      drag.moved = true;
      return;
    }
    if (gs.kind === "resize-freeform") {
      // Screen deltas, not world points: a top/left drag may move the camera
      // (to keep the content still), which would shift every world point.
      const scale = store.getSnapshot().camera.scale;
      store.setCanvasResizeDraft((x - gs.startScreenX) / scale, (y - gs.startScreenY) / scale);
      drag.moved = true;
      return;
    }
    if (gs.kind === "resize-topic") {
      const s = store.getSnapshot();
      const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const dx = toItemVector(store.doc.node(gs.nodeId)?.style.rotation, world.x - gs.startWorldX, world.y - gs.startWorldY).x;
      if (gs.side === "left") {
        // Right edge stays anchored; the left edge (position.x) follows the cursor.
        store.setResizeDraft(gs.nodeId, gs.startWidth - dx, {
          anchorRight: true,
          x: gs.startX + dx,
        });
      } else {
        store.setResizeDraft(gs.nodeId, gs.startWidth + dx);
      }
      drag.moved = true;
      return;
    }
    if (gs.kind === "pan") {
      store.panBy(dx, dy);
      return;
    }
    // Marquee: activate once the pointer moves 4px from the anchor, then
    // track the box in screen coords (the overlay div is positioned in
    // canvas-wrap space, same as localPoint).
    const marq = gs.kind === "marquee" ? gs : null;
    const mx0 = marq?.anchorX ?? null, my0 = marq?.anchorY ?? null;
    if (marq && mx0 !== null && my0 !== null && !marq.active) {
      if (Math.hypot(x - mx0, y - my0) >= 4) {
        marq.active = true;
        setMarquee({
          x: mx0,
          y: my0,
          w: Math.abs(x - mx0),
          h: Math.abs(y - my0),
        });
      }
    }
    if (marq?.active && mx0 !== null && my0 !== null) {
      setMarquee({
        x: Math.min(mx0, x),
        y: Math.min(my0, y),
        w: Math.abs(x - mx0),
        h: Math.abs(y - my0),
      });
      // Live preview of what the release will select: same geometry as the
      // commit path (world rect corners -> nodesInRect), repainted now so
      // the purple rings follow the box instead of appearing on release.
      const s = store.getSnapshot();
      const w0 = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, mx0, my0);
      const w1 = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const ids = marqueeIds(marq.scope, w0, w1);
      marqueeSelRef.current = ids.length > 0 ? new Set(ids) : null;
      schedule();
      return;
    }
    // Image move: the dragged image highlights the node under the pointer as
    // its new home (the "child" drop indicator); the source node is never a
    // target. Threshold before feedback, same as node dragging. The ghost
    // preview follows the cursor (set BEFORE setDrop — the store change
    // repaints synchronously and must already see it).
    // A gallery cell in flight: the ghost follows the cursor and the caret
    // marks the gap it would drop into. The target may be ANY topic — moving a
    // face from one tier to another is the same gesture as reordering inside
    // one, so both are resolved here and the store is told once, on release.
    if (gs.kind === "move-cell") {
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < 4) return;
      drag.moved = true;
      const s = store.getSnapshot();
      const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const rs = currentRenderState();
      const src = store.doc.node(gs.from.nodeId);
      const imageId = src?.style.gallery?.items[gs.from.index]?.id ?? null;
      sideDropRef.current = imageId ? sideDropAt(world.x, world.y, imageId) : null;
      if (sideDropRef.current) {
        gs.to = null;
        galleryDropRef.current = null;
        ghostRef.current = null;
        schedule();
        return;
      }
      const hit = rendererRef.current!.hitTest(rs, world.x, world.y);
      if (hit) {
        const moving = src?.style.gallery?.items[gs.from.index];
        const drop = galleryDropAt(hit, world.x, world.y, moving ? tileSpan(moving) : 1);
        gs.to = drop;
        galleryDropRef.current = drop;
      } else {
        gs.to = null;
        galleryDropRef.current = null;
      }
      ghostRef.current = imageId ? { imageId, x: world.x, y: world.y, nodeId: gs.from.nodeId } : null;
      schedule();
      return;
    }
    if (gs.kind === "resize-tile") {
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < 4) return;
      drag.moved = true;
      const world = screenToWorld(s0.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const at = rendererRef.current!.masonryPoint(currentRenderState(), gs.nodeId, world.x, world.y);
      if (!at) return;
      const next = resizeTile(gs.items, gs.index, gs, at.x - gs.startX, at.y - gs.startY, e.shiftKey);
      store.setGalleryTileDraft(gs.nodeId, next.items, next.index);
      return;
    }
    if (gs.kind === "resize-side-image") {
      const world = screenToWorld(s0.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const byX = (world.x - gs.startWorldX) * gs.signX, byY = (world.y - gs.startWorldY) * gs.signY * gs.aspect;
      store.setSideImageWidthDraft(gs.nodeId, gs.index, gs.startWidth + (Math.abs(byX) >= Math.abs(byY) ? byX : byY));
      return;
    }
    if (gs.kind === "slide-side-image") {
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < 4) return;
      drag.moved = true;
      const world = screenToWorld(s0.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const renderer = rendererRef.current!;
      const rs = currentRenderState();
      const upright = gs.on?.side === "left" || gs.on?.side === "right";
      const spot = renderer.sideTargetAt(rs, world.x, world.y, gs.on ? { nodeId: gs.on.nodeId, depth: upright ? gs.w : gs.h } : undefined);
      const box = spot ? renderer.nodeWorldRect(rs, spot.nodeId) : null;
      if (spot && box) {
        // The picture's centre slides, not the point it was grabbed at.
        const along = spot.side === "left" || spot.side === "right" ? (world.y - gs.grabY - box.y) / box.h : (world.x - gs.grabX - box.x) / box.w;
        const at = Math.max(0, Math.min(1, along));
        gs.on = { nodeId: spot.nodeId, side: spot.side };
        sideDropRef.current = { ...gs.on, at };
        ghostRef.current = null;
        store.setSideImageDraft({ ...gs.on, at });
      } else {
        gs.on = null;
        sideDropRef.current = null;
        ghostRef.current = { imageId: gs.imageId, x: world.x - gs.grabX, y: world.y - gs.grabY, nodeId: gs.nodeId, w: gs.w };
        store.setSideImageDraft(null);
      }
      schedule();
      return;
    }
    if (gs.kind === "move-image") {
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < 4) return;
      drag.moved = true;
      const s = store.getSnapshot();
      const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const rs = currentRenderState();
      const carried = store.doc.node(gs.nodeId)?.style[slotKey(gs.slot)];
      sideDropRef.current = carried ? sideDropAt(world.x, world.y, carried) : null;
      if (sideDropRef.current) {
        ghostRef.current = null;
        store.setDrop({ mode: "none", nodeId: gs.nodeId });
        schedule();
        return;
      }
      const srcNode = store.doc.node(gs.nodeId);
      // The dragged bitmap is the one from the grabbed slot — with side
      // images a node may hold several, and the ghost must follow the one
      // being moved.
      const srcImg = srcNode?.style[slotKey(gs.slot)] ?? null;
      const hit = rendererRef.current!.hitTest(rs, world.x, world.y);
      if (hit && hit !== gs.nodeId) {
        const r = rendererRef.current!.nodeWorldRect(rs, hit);
        const side = r ? nearestImageSide(r, world.x, world.y) : "top";
        gs.dropSlot = side;
        store.setDrop({ mode: "child", nodeId: hit });
        // Over a target the ghost SNAPS onto that slot instead of following
        // the cursor — the exact rect the image will occupy on drop.
        ghostRef.current = srcImg ? { imageId: srcImg, x: world.x, y: world.y, nodeId: hit, side } : null;
      } else {
        gs.dropSlot = "top";
        store.setDrop({ mode: "none", nodeId: gs.nodeId });
        ghostRef.current = srcImg ? { imageId: srcImg, x: world.x, y: world.y, nodeId: gs.nodeId } : null;
      }
      return;
    }
    if (gs.kind === "group-drag") {
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < 4) return;
      drag.moved = true;
      const w = screenToWorld(s0.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const d = store.snapGroupDelta(gs.nodeId, w.x - gs.startWorldX, w.y - gs.startWorldY, e.altKey ? 0 : GRID);
      store.setGroupDragDraft(d.dx, d.dy);
      return;
    }
    if (gs.kind === "boundary-drag") {
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < 4) return;
      drag.moved = true;
      const w = screenToWorld(s0.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const d = store.snapBoundaryDelta(w.x - gs.startWorldX, w.y - gs.startWorldY, e.altKey ? 0 : GRID);
      store.setBoundaryDragDraft(d.dx, d.dy);
      return;
    }
    // Only idle and a marquee still inside its 4px arm distance get here.
    if (gs.kind !== "node-drag") {
      const p = localPoint(e);
      const w = screenToWorld(s0.camera, sizeRef.current.w, sizeRef.current.h, p.x, p.y);
      const renderer = rendererRef.current;
      const rs = currentRenderState();
      const rh = renderer?.hitTestResize(rs, w.x, w.y) ?? null;
      const ih = renderer?.hitTestImageResize(rs, w.x, w.y) ?? null;
      const canvasCorner = renderer ? (canvasCornerAt(w.x, w.y) ?? ((e.ctrlKey || e.metaKey) ? topicTransformAt(w.x, w.y) : null)) : null;
      setResizeHover(!!rh);
      const onRelHandle = !!renderer && (!!renderer.hitTestConnectHandle(rs, w.x, w.y) || !!renderer.hitTestRelEnd(rs, w.x, w.y));
      const slider = renderer?.hitTestChartGrow(rs, w.x, w.y) ?? null;
      const tile = rh || ih ? null : tileEdgeAt(w.x, w.y);
      const hoverHit = rh || ih ? null : (renderer?.hitTest(rs, w.x, w.y) ?? null);
      const overTab = !!renderer && (!hoverHit || !!store.doc.node(hoverHit)?.style.freeform) && !!renderer.hitTestGroupTab(rs, w.x, w.y);
      const sideRect = s0.sideSel && renderer ? renderer.sideImageRect(rs, s0.sideSel.nodeId, s0.sideSel.index) : null;
      const overSide = !renderer || hoverHit ? null
        : sideRect && renderer.hitTestSideResize(rs, w.x, w.y) ? ((sideRect.item.side === "left") !== (sideRect.item.side === "top") ? "nesw-resize" : "nwse-resize")
        : renderer.hitTestSideImage(rs, w.x, w.y) ? "grab" : null;
      setHandleCursor(
        canvasCorner ? (
          canvasCorner.rotate ? "grab"
          : canvasCorner.corner === "n" || canvasCorner.corner === "s" ? "ns-resize"
          : canvasCorner.corner === "w" || canvasCorner.corner === "e" ? "ew-resize"
          : canvasCorner.corner === "nw" || canvasCorner.corner === "se" ? "nwse-resize" : "nesw-resize"
        )
        : onRelHandle ? "crosshair"
        : slider ? (slider.grow === "col" ? "ew-resize" : "ns-resize")
        : overTab ? "grab"
        : tile ? tileCursor(tile)
        : overSide,
      );
      setImgResizeHover(!!ih);
      store.setHover(hoverHit);
      return;
    }
    if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < 4) return;
    drag.moved = true;

    const s = store.getSnapshot();
    const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
    const renderer = rendererRef.current!;
    const rs = currentRenderState();
    // The dragged topic and its subtree travel with the cursor, so they must
    // not answer the hit test — the target has to be something that stayed put.
    //
    // This is invisible for a normal topic (~40px tall) and fatal for a special
    // one: a shape or a code topic has its box frozen at insert size, so the
    // crest you grabbed near its crown still covers 300px BELOW the cursor.
    // That body hid every topic underneath, the drop fell through to
    // "floating", the node kept following the cursor, and it kept covering —
    // so the lower ("after") half of a topic below could never be reached and
    // the node could only ever be dropped above one.
    const dragging = gs.nodeId; // a closure cannot re-narrow the state
    // In a diagram the shapes Tab grew from the dragged one ride along too.
    const riders = new Set(store.diagramDescendants(dragging));
    const movesWithCursor = (id: string): boolean => id === dragging || riders.has(id) || isDescendantOf(store.doc, dragging, id);
    // Diagram mode (draw.io): a shape is only ever moved, never dropped onto
    // another one to become its child. It follows the pointer, its subtree
    // with it, and stays wherever it is released.
    if (store.sheet.structure.structureType === "diagram" && !freeformOwner(store.sheet, dragging)) {
      store.setDrop({ mode: "floating", nodeId: dragging });
      store.setNodeDragDraft(dragging, world.x - gs.grabOffsetX, world.y - gs.grabOffsetY);
      return;
    }
    const hit = renderer.hitTest(rs, world.x, world.y, movesWithCursor);

    // A free picture held over a shape goes INTO it on release (top slot,
    // above the text), never becomes its child. It keeps following the
    // pointer; the shape shows the drop frame.
    const draggedNode = store.doc.node(dragging);
    if (hit && draggedNode && isBarePicture(draggedNode) && store.canTakePicture(hit, dragging)) {
      store.setDrop({ mode: "child", nodeId: hit });
      const owner = freeformOwner(store.sheet, dragging)!;
      const at = snapInCanvas(owner, world.x - gs.grabOffsetX, world.y - gs.grabOffsetY, e.altKey);
      store.setNodeDragDraft(dragging, at.x, at.y);
      return;
    }

    // Diagram: a shape held over another shape becomes its Tab child on
    // release (grandparent, sibling, cousin...). It keeps following the
    // pointer; the target shows the drop frame.
    if (hit && store.canDiagramReparent(dragging, hit)) {
      store.setDrop({ mode: "child", nodeId: hit });
      const owner = freeformOwner(store.sheet, dragging)!;
      const at = snapInCanvas(owner, world.x - gs.grabOffsetX, world.y - gs.grabOffsetY, e.altKey);
      store.setNodeDragDraft(dragging, at.x, at.y);
      return;
    }

    // Gravitating topics (core/orbit.ts): a child held over its own parent
    // lands ON its box; a gravitating one carried over its parent or over
    // empty space stays on it, clamped to the 2/3 rule. Over any other topic
    // the ordinary drop applies, and the drop makes it a normal child again.
    if (draggedNode?.parentId && store.canOrbit(dragging) && (hit === draggedNode.parentId || (!hit && draggedNode.style.orbit))) {
      store.setDrop({ mode: "orbit", nodeId: draggedNode.parentId });
      store.setOrbitDraft(dragging, world.x - gs.grabOffsetX, world.y - gs.grabOffsetY);
      return;
    }

    let dropMode: "child" | "before" | "after" | "floating" | "none" = "none";
    if (hit) {
      const r = renderer.nodeWorldRect(rs, hit);
      if (r) {
        const owner = store.doc.node(hit)?.style.freeform ? hit : freeformOwner(store.sheet, hit);
        const draggedOwner = freeformOwner(store.sheet, dragging);
        if (owner && (owner === draggedOwner || store.doc.node(hit)?.style.freeform)) {
          store.setDrop({ mode: "child", nodeId: owner });
          if (owner === draggedOwner) {
            const at = snapInCanvas(owner, world.x - gs.grabOffsetX, world.y - gs.grabOffsetY, e.altKey);
            store.setNodeDragDraft(dragging, at.x, at.y);
          }
          else store.resetNodeDragDraft(dragging);
          return;
        }
        const relY = (world.y - r.y) / r.h;
        dropMode = relY < 0.28 ? "before" : relY > 0.72 ? "after" : "child";
        store.setDrop({ mode: dropMode, nodeId: hit });
      }
    } else if (freeformOwner(store.sheet, dragging)) {
      // An item of a canvas dragged past its edge, over nothing else: it stays
      // in its canvas and follows the pointer; on release the canvas grows on
      // that side (draw.io's endless page). Dropping it on another topic still
      // takes it out.
      const owner = freeformOwner(store.sheet, dragging)!;
      store.setDrop({ mode: "child", nodeId: owner });
      const at = snapInCanvas(owner, world.x - gs.grabOffsetX, world.y - gs.grabOffsetY, e.altKey);
      store.setNodeDragDraft(dragging, at.x, at.y);
      return;
    } else {
      // Only main topics (root children) and floating topics can be pinned to
      // a free position — deeper hierarchical nodes stay in the auto layout.
      const dragged = store.doc.node(dragging);
      const canFloat = !!dragged && (!dragged.parentId || dragged.parentId === store.sheet.rootNodeId);
      dropMode = canFloat ? "floating" : "none";
      store.setDrop({ mode: dropMode, nodeId: dragging });
    }
    // Live follow (fluid drag): while the node is free-floating it follows
    // the cursor and its subtree re-flows around it every move. Over a drop
    // target it returns to its slot so the reorder indicator stays usable;
    // deeper nodes never float, so nothing moves for them.
    if (dropMode === "floating") {
      store.setNodeDragDraft(dragging, world.x - gs.grabOffsetX, world.y - gs.grabOffsetY);
    } else {
      store.resetNodeDragDraft(dragging);
    }
  };

  const onPointerUp = (e: RPointerEvent): void => {
    if (e.pointerType === "touch") return touchRef.current.up(e.pointerId);
    const drag = dragRef.current;
    const gs = gesture.state;
    if (gs.kind === "idle") return trace.ignored("pointerup", "no gesture in progress");
    // The previews are read first: ending the gesture clears them.
    const draft = relDraftRef.current;
    const live = chartGrowRef.current;
    const border = sideDropRef.current;
    endGesture("pointerup");
    if (gs.kind === "ink-stroke") return store.addInkStroke(gs.canvasId, gs.stroke);
    if (gs.kind === "ink-erase") return store.eraseInkStrokes(gs.canvasId, gs.erased);
    if (gs.kind === "connect") {
      const c = gs.grip;
      if (drag.moved && draft?.target) {
        if (c.kind === "new") {
          const id = store.createRelationship(c.fromId, draft.target, {
            fromAnchor: c.fromAnchor,
            toAnchor: draft.rel.toAnchor,
            ...NEW_ARROW,
          });
          if (id) store.selectRelationship(id);
        } else {
          store.reconnectRelationship(c.relId, c.end, draft.target, c.end === "to" ? draft.rel.toAnchor : draft.rel.fromAnchor);
        }
      } else if (drag.moved) {
        trace.ignored("pointerup:connect", "released on no topic", { kind: c.kind });
      }
      return;
    }
    if (gs.kind === "rel-bend") {
      if (!drag.moved || !draft) return void trace.ignored("pointerup:rel-bend", "no drag", { id: gs.relId });
      const r = draft.rel;
      store.setRelationship(gs.relId, { waypoints: r.waypoints, labelOffset: r.labelOffset, fromAnchor: r.fromAnchor, toAnchor: r.toAnchor });
      trace.applied("pointerup:rel-bend", { id: gs.relId, mode: gs.mode, bends: r.waypoints?.length ?? 0 });
      return;
    }
    if (gs.kind === "chart-grow") {
      const g = gs;
      // A click without a drag keeps the old "+": one more.
      const delta = drag.moved ? (live?.delta ?? 0) : 1;
      if (delta !== 0) store.resizeChart(g.id, g.grow === "row" ? delta : 0, g.grow === "col" ? delta : 0);
      else trace.ignored("pointerup:chart-grow", "slider back where it started", { id: g.id });
      return;
    }
    if (gs.kind === "group-drag") {
      if (drag.moved) {
        const { x, y } = localPoint(e);
        const w = screenToWorld(store.getSnapshot().camera, sizeRef.current.w, sizeRef.current.h, x, y);
        const d = store.snapGroupDelta(gs.nodeId, w.x - gs.startWorldX, w.y - gs.startWorldY, e.altKey ? 0 : GRID);
        store.commitGroupDrag(d.dx, d.dy);
      } else {
        store.cancelGroupDrag();
        store.select(gs.nodeId, { additive: false });
      }
      return;
    }
    if (gs.kind === "boundary-drag") {
      if (drag.moved) {
        const { x, y } = localPoint(e);
        const w = screenToWorld(store.getSnapshot().camera, sizeRef.current.w, sizeRef.current.h, x, y);
        const d = store.snapBoundaryDelta(w.x - gs.startWorldX, w.y - gs.startWorldY, e.altKey ? 0 : GRID);
        store.commitBoundaryDrag(d.dx, d.dy);
      } else {
        store.cancelBoundaryDrag();
      }
      return;
    }
    if (gs.kind === "marquee") {
      // A plain click on empty canvas never armed the box: nothing to select.
      if (!gs.active) return;
      const s = store.getSnapshot();
      const { x, y } = localPoint(e);
      const w0 = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, gs.anchorX, gs.anchorY);
      const w1 = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const ids = marqueeIds(gs.scope, w0, w1);
      if (ids.length > 0) store.selectMany(ids, { additive: e.shiftKey || e.ctrlKey || e.metaKey });
      return;
    }
    if (gs.kind === "resize-image" || gs.kind === "resize-side-image") return store.commitImageResize();
    if (gs.kind === "slide-side-image") return drag.moved ? store.commitSideImageDrag() : store.cancelSideImageDrag();
    if (gs.kind === "resize-tile") return store.commitGalleryTile(gs.nodeId);
    if (gs.kind === "resize-topic") return store.commitResize();
    if (gs.kind === "resize-freeform") return store.commitCanvasResize();
    if (gs.kind === "resize-item") return store.commitItemResize();
    if (gs.kind === "transform-topic") return store.commitTopicTransform();
    if (gs.kind === "rotate-item") return store.commitItemRotate();
    if (gs.kind === "pan") return;
    // Gallery cell dropped (T25). A plain click never moves anything: the
    // threshold in pointermove is what separates "grabbed it" from "clicked
    // near it", exactly as for the slot images.
    if (gs.kind === "move-cell") {
      if (drag.moved && border) store.moveToSide({ nodeId: gs.from.nodeId, cell: gs.from.index }, border.nodeId, border.side, border.at);
      else if (drag.moved && gs.to) store.moveGalleryCellTo(gs.from.nodeId, gs.from.index, gs.to.nodeId, gs.to.index, gs.to.col);
      return;
    }
    // Image move dropped: assign the image to the highlighted node. A plain
    // click (no move) only leaves the image selected — never moves it.
    if (gs.kind === "move-image") {
      if (drag.moved && border) store.moveToSide({ nodeId: gs.nodeId, slot: gs.slot }, border.nodeId, border.side, border.at);
      else if (drag.moved) {
        const drop = store.getSnapshot().drop;
        if (drop && drop.mode !== "none" && drop.nodeId !== gs.nodeId) {
          if (store.doc.node(drop.nodeId)?.style.freeform) {
            const { x, y } = localPoint(e);
            const world = screenToWorld(store.getSnapshot().camera, sizeRef.current.w, sizeRef.current.h, x, y);
            store.moveImageIntoFreeform(gs.nodeId, gs.slot, drop.nodeId, world.x, world.y);
          } else store.assignImageToNode(gs.nodeId, drop.nodeId, gs.dropSlot, gs.slot);
        }
      }
      store.setDrop(null);
      return;
    }
    // gs is a node drag: every other gesture has returned above.
    const s = store.getSnapshot();
    const drop = s.drop;
    // A free picture released on a shape: into the shape (see pointermove).
    const draggedNode = store.doc.node(gs.nodeId);
    if (drag.moved && drop?.mode === "child" && draggedNode && isBarePicture(draggedNode) && store.canTakePicture(drop.nodeId, gs.nodeId)) {
      store.cancelNodeDrag();
      store.dropPictureInto(gs.nodeId, drop.nodeId);
      store.setDrop(null);
      return;
    }
    // Diagram: released on another shape — it becomes that shape's Tab child
    // (the drag preview is undone first; the tree layout places it).
    if (drag.moved && drop?.mode === "child" && store.canDiagramReparent(gs.nodeId, drop.nodeId)) {
      store.cancelNodeDrag();
      store.diagramReparent(gs.nodeId, drop.nodeId);
      store.setDrop(null);
      return;
    }
    if (drag.moved && drop && drop.mode !== "none") {
      const { x, y } = localPoint(e);
      const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const target = drop.mode === "floating" ? null : drop.nodeId;
      // Into a canvas: the same grid the drag showed.
      const into = target && store.doc.node(target)?.style.freeform ? target : null;
      const at = snapInCanvas(into, world.x - gs.grabOffsetX, world.y - gs.grabOffsetY, e.altKey);
      store.commitNodeDrag(gs.nodeId, target, drop.mode, at.x, at.y);
    } else {
      // A plain click, or a release over nowhere it can land.
      store.cancelNodeDrag();
    }
  };

  const onDblClick = (e: RMouseEvent): void => {
    // A double tap must not create a floating topic or open the editor.
    if (touchRef.current.fromTouch()) return;
    const s = store.getSnapshot();
    const { x, y } = localPoint(e as unknown as RPointerEvent);
    const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
    const renderer = rendererRef.current!;
    // Two quick pen dots (a colon, an umlaut) are writing, not a double click.
    if (s.mode === "ink" && inkCanvasAt(world.x, world.y)) return trace.ignored("dblclick", "writing with the pen");
    // Double click on a bend of the selected relationship removes it (draw.io);
    // on an elbow line's segment, it gives the line back its automatic route.
    const bend = s.relSel ? renderer.hitTestBend(currentRenderState(), world.x, world.y) : null;
    const relB = s.relSel ? store.sheet.relationships.find((r) => r.id === s.relSel) : undefined;
    if (bend && relB && bend.kind !== "insert") {
      const wps = relB.connector === "elbow" ? [] : (relB.waypoints ?? []).filter((_, i) => i !== bend.index);
      store.setRelationship(relB.id, { waypoints: wps.length ? wps : undefined });
      trace.applied("dblclick:rel-bend-remove", { id: relB.id, left: wps.length });
      return;
    }
    const hit = renderer.hitTest(currentRenderState(), world.x, world.y);
    // Double-click on a group's line or tab renames it inline (and focuses the
    // Inspector field if open). Checked before the diagram-page / freeform
    // insert picker so groups on a diagram canvas can be renamed too.
    const grpId = renderer.hitTestGroup(currentRenderState(), world.x, world.y);
    if (grpId && (!hit || isDiagramPage(store.sheet, hit) || store.doc.node(hit)?.style.freeform)) {
      store.selectGroup(grpId);
      setGroupTitleEdit(grpId);
      window.dispatchEvent(new CustomEvent("r-node:focus-group-title", { detail: { id: grpId } }));
      trace.applied("dblclick:group-title", { id: grpId });
      return;
    }
    if (hit) {
      if (store.doc.node(hit)?.style.freeform) {
        // Empty part of a canvas: offer text or a shape, draw.io style.
        trace.applied("dblclick:freeform-insert", { id: hit });
        setFfInsert({ parentId: hit, world, screen: { x, y } });
        return;
      }
      // A code topic is read-only (T22) and a gallery topic's body is
      // pictures (T25): select and return instead of mounting the RichEditor
      // overlay. startEdit refuses both too — this skips the call entirely so
      // the overlay never even starts to mount (the one thing that would drag
      // this feature into the §3 parity contract).
      if (store.sheet.nodes[hit]?.style.gallery) {
        // Double click on a CELL renames it in place: a plain <input> opens
        // over its title band with the text selected, so typing replaces it
        // and Ctrl+C copies it. Still no rich editor on the canvas — the
        // field owns none of the §3 contract.
        const cellHit = renderer.hitTestGalleryCell(currentRenderState(), world.x, world.y);
        if (cellHit?.nodeId === hit && store.sheet.nodes[hit]?.style.gallery?.masonry) {
          // No title band here: a double click undoes the crop of a resize.
          store.selectGalleryCell(hit, cellHit.index);
          store.resetGalleryTile(hit, cellHit.index);
        } else if (cellHit && cellHit.nodeId === hit) {
          store.selectGalleryCell(cellHit.nodeId, cellHit.index);
          setCaptionEdit({ nodeId: cellHit.nodeId, index: cellHit.index });
          trace.applied("dblclick:caption-edit", { id: cellHit.nodeId, index: cellHit.index });
        } else if (store.sheet.nodes[hit]?.style.gallery?.chart) {
          // Outside the slots, a chart's title is renamed in place like any
          // topic's (startEdit lets charts through).
          store.startEdit(hit);
        } else {
          store.select(hit);
        }
        return;
      }
      if (store.sheet.nodes[hit]?.style.code) {
        store.select(hit);
        return;
      }
      store.startEdit(hit);
    } else {
      store.createFloatingAt(world.x - 60, world.y - 18);
    }
  };

  const onContextMenu = (e: RMouseEvent): void => {
    // The native menu is suppressed either way (a right-drag pan must not
    // leave one behind). A right-click ON a topic opens the node menu: New
    // subtopic / New code topic / Delete / Change color. Right-clicking the
    // empty canvas keeps no menu — the user asked for the node one.
    e.preventDefault();
    // A finger's long press is handled by the gesture timer; the browser's
    // own contextmenu for it (Android) would open the menu a second time.
    if (touchRef.current.fromTouch()) return;
    const { x, y } = localPoint(e as unknown as RPointerEvent);
    openNodeMenu(x, y, e.clientX, e.clientY);
  };

  /** Open the node menu for the topic under canvas point (x, y), placed at the
   *  client point — the right-click and the long press share it. */
  const openNodeMenu = (x: number, y: number, clientX: number, clientY: number): void => {
    // No menu while the pen or eraser is in hand: Windows also turns a pen held
    // still into a right-click, which would interrupt a slow stroke.
    if (store.getSnapshot().mode === "ink") return trace.ignored("contextmenu", "pen or eraser active");
    if (store.getSnapshot().editingId) return; // the editor owns right-click (paste etc.)
    const s = store.getSnapshot();
    const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
    const hit = rendererRef.current?.hitTest(currentRenderState(), world.x, world.y)
      ?? rendererRef.current?.hitTestSideImage(currentRenderState(), world.x, world.y)?.nodeId ?? null;
    // A group's line, title tab, or interior answers with the group's menu
    // when no mind-map topic itself was right-clicked.
    const groupHit = rendererRef.current?.hitTestGroup(currentRenderState(), world.x, world.y, { includeInterior: true }) ?? null;
    if (groupHit && (!hit || isDiagramPage(store.sheet, hit) || store.doc.node(hit)?.style.freeform)) {
      const r = canvasRef.current!.parentElement!.getBoundingClientRect();
      setCtxMenu(null);
      setGroupMenu({ x: clientX - r.left, y: clientY - r.top, groupId: groupHit });
      return;
    }
    if (!hit) return;
    // A diagram's page is the paper, not a topic: empty paper has no menu,
    // as empty map has none.
    if (isDiagramPage(store.sheet, hit)) return trace.ignored("contextmenu", "diagram page");
    const rect = canvasRef.current!.parentElement!.getBoundingClientRect();
    // A chart answers with its BOX menu when a box is selected: right-clicking
    // a box selects it first, and a box selected earlier stays the target.
    // With no box selected the chart gets the ordinary topic menu.
    if (store.doc.node(hit)?.style.gallery?.chart) {
      const cellHit = rendererRef.current?.hitTestGalleryCell(currentRenderState(), world.x, world.y) ?? null;
      if (cellHit?.nodeId === hit) store.selectGalleryCell(hit, cellHit.index);
      const sel = store.getSnapshot().gallerySel;
      if (sel?.nodeId === hit) {
        setGroupMenu(null);
        setCtxMenu({ x: clientX - rect.left, y: clientY - rect.top, nodeId: hit, cell: sel.index });
        return;
      }
    }
    // A topic already inside a marquee multi-selection keeps the WHOLE
    // selection: the menu's Change color then recolours every selected topic,
    // not just the one clicked. Right-clicking an unselected topic selects it
    // alone (the same rule the Inspector's picker follows).
    if (!s.selection.includes(hit)) store.select(hit);
    setGroupMenu(null);
    setCtxMenu({ x: clientX - rect.left, y: clientY - rect.top, nodeId: hit });
  };

  // Finger gestures (see touchGestures.ts). The handlers go through a ref
  // refreshed every render, so the long-lived recogniser never calls a stale
  // closure.
  const touchCb = {
    tap: (x: number, y: number): void => {
      const s = store.getSnapshot();
      const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
      const hit = rendererRef.current?.hitTest(currentRenderState(), world.x, world.y) ?? null;
      trace.applied("touch:tap", { id: hit });
      if (hit) store.select(hit, { additive: false });
      else store.clearSelection();
    },
    longPress: openNodeMenu,
  };
  const touchCbRef = useRef(touchCb);
  touchCbRef.current = touchCb;
  const touchRef = useRef<TouchGestures>(null as unknown as TouchGestures);
  if (!touchRef.current) {
    touchRef.current = new TouchGestures({
      pan: (dx, dy) => store.panBy(dx, dy),
      zoom: (sx, sy, f) => store.zoomAt(sx, sy, f, sizeRef.current.w, sizeRef.current.h),
      tap: (x, y) => touchCbRef.current.tap(x, y),
      longPress: (x, y, cx, cy) => touchCbRef.current.longPress(x, y, cx, cy),
    });
  }
  useEffect(() => () => touchRef.current.dispose(), []);

  // -------------------------------------------------------------------------
  // Wrapper-level pan over the editing overlay
  // -------------------------------------------------------------------------
  // Bound in CAPTURE phase on .canvas-wrap (see the main effect): capture runs
  // before any stopPropagation an inner element could do, so right/middle-drag
  // over the Lexical overlay pans the map even while editing. The left button
  // is never touched here — it stays with the editor (text selection/caret).

  const onWrapPointerDown = (e: RPointerEvent): void => {
    if (e.target === canvasRef.current) return; // the canvas path handles it
    if (e.button !== 2 && e.button !== 1) return; // never steal left-click
    if (!store.getSnapshot().editingId) return;
    e.preventDefault();
    cancelGesture("stale-on-pointerdown");
    const { x, y } = localPoint(e);
    const drag = dragRef.current;
    drag.startX = x;
    drag.startY = y;
    drag.lastX = x;
    drag.lastY = y;
    gesture.to({ kind: "pan", over: "overlay" }, "pointerdown");
    panMovedRef.current = false;
    try {
      canvasRef.current!.parentElement!.setPointerCapture(e.pointerId);
    } catch {
      /* capture unavailable (e.g. synthetic event) */
    }
  };

  const overlayPanning = (): boolean => {
    const g = gesture.state;
    return g.kind === "pan" && g.over === "overlay";
  };

  const onWrapPointerMove = (e: RPointerEvent): void => {
    if (!overlayPanning()) return;
    const drag = dragRef.current;
    const { x, y } = localPoint(e);
    const dx = x - drag.lastX;
    const dy = y - drag.lastY;
    drag.lastX = x;
    drag.lastY = y;
    if (Math.hypot(x - drag.startX, y - drag.startY) > 3) panMovedRef.current = true;
    store.panBy(dx, dy);
  };

  const onWrapPointerUp = (e: RPointerEvent): void => {
    if (!overlayPanning()) return;
    endGesture("pointerup");
    const wrap = canvasRef.current?.parentElement;
    if (wrap?.hasPointerCapture(e.pointerId)) {
      try {
        wrap.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
    }
  };

  const onWrapContextMenu = (e: RMouseEvent): void => {
    // A real right-drag pan must not leave a browser context menu behind;
    // a plain right-click on the editor keeps the native menu (paste etc.).
    if (panMovedRef.current) {
      e.preventDefault();
      panMovedRef.current = false;
    }
  };

  /** Where a drop over a gallery lands: a gap between cells, the slot itself
   *  on a chart, whose slots are fixed, or a place in one column of a
   *  seamless gallery. `span` is the width, in columns, of the moved picture. */
  const galleryDropAt = (nodeId: string, wx: number, wy: number, span = 1): NonNullable<RenderState["galleryDrop"]> & { col?: number } => {
    const rs = currentRenderState();
    const gallery = store.doc.node(nodeId)?.style.gallery;
    const at = gallery?.masonry ? rendererRef.current?.masonryPoint(rs, nodeId, wx, wy) : null;
    if (gallery && at) {
      const drop = masonryDropAt(gallery.items, at.x, at.y, span);
      return { nodeId, index: drop.before, col: drop.col, line: drop.line };
    }
    const rects = rendererRef.current?.galleryCellRects(rs, nodeId) ?? [];
    return { nodeId, index: gallery?.chart ? chartSlotIndex(rects, wx, wy) : galleryInsertIndex(rects, wx, wy) };
  };

  /** The draggable edges of a seamless gallery's picture under a world point,
   *  with that point in the gallery's columns; null away from any edge. */
  const tileEdgeAt = (wx: number, wy: number): (TileEdges & { x: number; y: number }) | null => {
    const s = store.getSnapshot();
    if (s.relFrom) return null;
    const renderer = rendererRef.current;
    const rs = currentRenderState();
    const cell = renderer?.hitTestGalleryCell(rs, wx, wy);
    const at = cell ? renderer!.masonryPoint(rs, cell.nodeId, wx, wy) : null;
    if (!cell || !at) return null;
    const edges = tileEdgesAt(store.doc.node(cell.nodeId)!.style.gallery!.items, cell.index, at.x, at.y, TILE_EDGE_PX / s.camera.scale / at.colW);
    return edges && { ...edges, x: at.x, y: at.y };
  };

  const currentRenderState = (): RenderState => {
    const s = store.getSnapshot();
    return {
      sheet: store.sheet,
      // Enables the renderer's placement cache. Every geometry change ends in
      // a notify(), which bumps this — so a stale placement cannot outlive the
      // change that invalidates it.
      rev: store.revision,
      camera: s.camera,
      selection: new Set(s.selection),
      editingId: s.editingId,
      hoverId: s.hoverId,
      drop: s.drop,
      themeName: s.theme,
      viewW: sizeRef.current.w,
      viewH: sizeRef.current.h,
      relSel: s.relSel,
      groupSel: s.groupSel,
      showLinks: s.showLinks,
      summarySel: s.summarySel,
      // MUST match the state `paint` builds, field for field. This one was
      // missing here: selecting an image drew its ring (paint had it) while
      // the resize handle could not be grabbed (the hit tests read this), so
      // the picture said "grab me" and the hit test had never heard of the
      // selection. A field present in one copy and absent from the other is a
      // feature that looks present and is not.
      imageSel: s.imageSel,
      imageSlot: s.imageSlot,
      gallerySel: s.gallerySel,
      ghostImage: ghostRef.current,
      galleryDrop: galleryDropRef.current,
      sideSel: s.sideSel,
      sideDrop: sideDropRef.current,
      marqueeSel: marqueeSelRef.current,
      relDraft: relDraftRef.current,
      chartGrow: chartGrowRef.current,
      shownCanvasNote: s.shownCanvasNote,
      inkDraft: inkDraftRef.current,
      inkErased: inkErasedRef.current,
    };
  };

  const renderStateRef = useRef(currentRenderState);
  renderStateRef.current = currentRenderState;

  /** The border a dragged picture is close to, with the picture's outline; null away from any. */
  const sideDropAt = (wx: number, wy: number, imageId?: string, natural?: { w: number; h: number }): RenderState["sideDrop"] => {
    const spot = rendererRef.current?.sideTargetAt(currentRenderState(), wx, wy) ?? null;
    if (!spot) return null;
    const pic = natural ?? store.sheet.attachments.find((a) => a.id === imageId);
    const w = defaultSideWidth(pic?.w ?? 0, pic?.h ?? 0);
    const h = pic && pic.w > 0 ? (w * pic.h) / pic.w : w;
    return { ...spot, preview: { w, h, imageId } };
  };

  // -------------------------------------------------------------------------
  // External drag ghost (Explorer / browser drags)
  // -------------------------------------------------------------------------

  const clearExternalGhost = useCallback(() => {
    const g = extGhostRef.current;
    if (g?.revoke) URL.revokeObjectURL(g.src);
    extGhostRef.current = null;
    extDropSideRef.current = null;
    // The caret was only shown because a drag was over a gallery; it must not
    // outlive the drag (dragleave, or the drop itself).
    galleryDropRef.current = null;
    sideDropRef.current = null;
    schedule();
    setExtGhostSrc(null);
  }, [schedule]);

  /** Resolve the dragged payload into a previewable src, once per drag. */
  const ensureExternalGhost = useCallback((dt: DataTransfer) => {
    if (extGhostRef.current) return; // already resolved for this drag
    const file = firstImageFile(dt.files);
    let src: string | null = null;
    let revoke = false;
    if (file) {
      src = URL.createObjectURL(file);
      revoke = true;
    } else {
      src = firstUriFromList(dt.getData("text/uri-list"));
    }
    if (!src) return;
    extGhostRef.current = { src, revoke };
    setExtGhostSrc(src);
  }, []);

  // -------------------------------------------------------------------------
  // Inline editor overlay
  // -------------------------------------------------------------------------

  // The inline caption field follows its cell through pan and zoom: its rect
  // is re-read from the renderer on every render, like the editing overlay's.
  let captionField: JSX.Element | null = null;
  if (captionEdit) {
    const item = store.doc.node(captionEdit.nodeId)?.style.gallery?.items[captionEdit.index];
    const band = item ? rendererRef.current?.galleryCaptionRect(currentRenderState(), captionEdit.nodeId, captionEdit.index) : null;
    if (item && band) {
      const tl = worldToScreen(state.camera, viewSize.w, viewSize.h, band.x, band.y);
      const { nodeId, index } = captionEdit;
      captionField = (
        <CaptionField
          key={`${nodeId}:${index}`}
          rect={{ left: tl.x, top: tl.y, width: band.w * state.camera.scale, height: band.h * state.camera.scale }}
          fontSize={GALLERY_CAPTION_SIZE * state.camera.scale}
          caption={item.caption ?? ""}
          onCommit={(text) => {
            setCaptionEdit(null);
            store.setGalleryCaption(nodeId, index, text);
          }}
          onCancel={() => setCaptionEdit(null)}
        />
      );
    }
  } else if (groupTitleEdit) {
    const grp = store.sheet.boundaries.find((g) => g.id === groupTitleEdit);
    const band = grp ? rendererRef.current?.groupTabWorldRect(currentRenderState(), groupTitleEdit) : null;
    if (grp && band) {
      const tl = worldToScreen(state.camera, viewSize.w, viewSize.h, band.x, band.y);
      const gid = groupTitleEdit;
      captionField = (
        <CaptionField
          key={`grp:${gid}`}
          rect={{ left: tl.x, top: tl.y, width: band.w * state.camera.scale, height: band.h * state.camera.scale }}
          fontSize={GROUP_LABEL_FONT * state.camera.scale}
          caption={grp.label ?? ""}
          placeholder="Group title"
          ariaLabel="Group title"
          onCommit={(text) => {
            setGroupTitleEdit(null);
            const trimmed = text.trim();
            store.setGroup(gid, { label: trimmed || undefined, ...(trimmed ? { hideLabel: undefined } : {}) });
          }}
          onCancel={() => setGroupTitleEdit(null)}
        />
      );
    }
  }

  let editStyle: CSSProperties | null = null;
  // The overlay wears the node's painted colors; resolving them in the
  // renderer keeps branch palettes in one place.
  let editColors: { fill: string; text: string } | undefined;
  if (state.editingId) {
    const n = store.doc.node(state.editingId);
    if (n) {
      // The overlay box must match the canvas box: same measurer, same image
      // resolver (invariant I9) — otherwise the node jumps on double-click.
      // Memoized on the sheet: building it inline reallocated the map on every
      // render, which is invisible at 20 nodes and is not at 5.000.
      const m = measureNode(n, overlayMeasurer, overlayImageResolver(store.sheet));
      const { x, y } = worldToScreen(state.camera, viewSize.w, viewSize.h, n.position.x, n.position.y);
      editStyle = {
        left: x,
        top: y,
        width: m.w * state.camera.scale,
        height: m.h * state.camera.scale,
      };
      editColors = rendererRef.current?.nodeColors(currentRenderState(), state.editingId) ?? undefined;
    }
  }

  // The canvas is opaque now (subpixel text, see Renderer.opaqueCanvas), so a
  // CSS vignette behind it would never show.
  const useVignette = false;

  /**
   * The canvas a dropped picture becomes a free item of, or null. A picture
   * dropped on a canvas, or on an item inside one, lands on the canvas as its
   * own item (draw.io) — EXCEPT on a chart or gallery item, which takes it in
   * the cell under the cursor like anywhere else. Every shape of a diagram is
   * an item of its page, so without that exception a chart in a diagram
   * could never be filled by dropping.
   */
  const imageDropBoard = (hit: string | null): string | null => {
    if (!hit) return null;
    const n = store.doc.node(hit);
    if (n?.style.freeform) return hit;
    if (n?.style.gallery) return null;
    return freeformOwner(store.sheet, hit);
  };

  // Diagram mode's shape bar: page point → world, and the view's centre.
  const paletteToWorld = useCallback((clientX: number, clientY: number): { x: number; y: number } | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const r = canvas.getBoundingClientRect();
    if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) return null;
    const cam = store.getSnapshot().camera;
    return screenToWorld(cam, sizeRef.current.w, sizeRef.current.h, clientX - r.left, clientY - r.top);
  }, [store]);
  const paletteViewCenter = useCallback((): { x: number; y: number } => {
    const cam = store.getSnapshot().camera;
    return { x: cam.x, y: cam.y };
  }, [store]);

  return (
    <div
      className="canvas-wrap"
      style={useVignette ? { background: vignetteFor(THEMES[state.theme].background) } : undefined}
      onPointerDownCapture={onWrapPointerDown}
      onPointerMoveCapture={onWrapPointerMove}
      onPointerUpCapture={onWrapPointerUp}
      onContextMenuCapture={onWrapContextMenu}
      // Whatever ends a press without a release (the OS taking the pointer, a
      // pen leaving range) ends the gesture too, or it would stay in the hand.
      onPointerCancel={() => cancelGesture("pointercancel")}
      onLostPointerCapture={() => cancelGesture("lost-capture")}
    >
      <canvas
        ref={canvasRef}
        className="canvas"
        style={{
          cursor:
            gesture.state.kind === "connect" ? "crosshair"
            : gesture.state.kind === "chart-grow" ? (gesture.state.grow === "col" ? "ew-resize" : "ns-resize")
            : gesture.state.kind === "rotate-item" || gesture.state.kind === "boundary-drag" ? "grabbing"
            : gesture.state.kind === "resize-freeform" || gesture.state.kind === "resize-item" || gesture.state.kind === "transform-topic" ? (
              gesture.state.corner === "n" || gesture.state.corner === "s" ? "ns-resize"
              : gesture.state.corner === "w" || gesture.state.corner === "e" ? "ew-resize"
              : gesture.state.corner === "nw" || gesture.state.corner === "se" ? "nwse-resize" : "nesw-resize"
            )
            : gesture.state.kind === "slide-side-image" ? "grabbing"
            : gesture.state.kind === "resize-tile" ? tileCursor(gesture.state)
            : handleCursor ? handleCursor
            : imgResizeHover || gesture.state.kind === "resize-image"
              ? "nwse-resize"
              : resizing || resizeHover
                ? "ew-resize"
                : panning
                  ? "grabbing"
                  : state.mode === "pan"
                    ? "grab"
                    : state.mode === "ink"
                      ? "crosshair"
                      : "default",
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={(e) => {
          if (e.pointerType === "touch") touchRef.current.up(e.pointerId, true);
        }}
        onPointerLeave={() => {
          store.setPointerScreen(null);
          store.setHover(null);
          setResizeHover(false);
          setImgResizeHover(false);
        }}
        onDoubleClick={onDblClick}
        onContextMenu={onContextMenu}
        onDragOver={(e) => {
          // A shape from the library (T23). It must land ON a topic — the shape
          // becomes its child — so over empty canvas the drop is refused right
          // here, by leaving dropEffect at "none".
          if (e.dataTransfer.types.includes(SHAPE_DRAG_TYPE)) {
            e.preventDefault();
            const { x, y } = localPoint(e as unknown as RPointerEvent);
            const s = store.getSnapshot();
            const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
            const hit = rendererRef.current?.hitTest(currentRenderState(), world.x, world.y) ?? null;
            store.setHover(hit);
            store.setDrop(hit ? { mode: "child", nodeId: hit } : null);
            e.dataTransfer.dropEffect = hit ? "copy" : "none";
            return;
          }
          // A web search result (WebSearchPanel) lands anywhere: a box, a
          // topic, or empty canvas, which makes a new topic. One with a picture
          // also carries text/uri-list and takes the image path below, for
          // its ghost and the gallery caret.
          if (e.dataTransfer.types.includes(WEB_ITEM_DRAG_TYPE) && !e.dataTransfer.types.includes("text/uri-list")) {
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            return;
          }
          // Accept the drop (T13-2): without preventDefault the browser would
          // navigate away on drop. Highlight the node under the cursor while
          // dragging so the user sees the target.
          if (!acceptsExternalDrop(e.dataTransfer) && e.dataTransfer.types.includes("text/plain")) {
            const { x, y } = localPoint(e as unknown as RPointerEvent);
            const world = screenToWorld(store.getSnapshot().camera, sizeRef.current.w, sizeRef.current.h, x, y);
            const hit = rendererRef.current?.hitTest(currentRenderState(), world.x, world.y);
            const owner = hit && (store.doc.node(hit)?.style.freeform ? hit : freeformOwner(store.sheet, hit));
            if (owner) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; store.setHover(owner); }
            return;
          }
          if (!acceptsExternalDrop(e.dataTransfer)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          // Ghost preview: resolve the dragged payload once, then pin the
          // image under the cursor (direct DOM update — dragover fires at
          // ~10Hz and React re-renders are wasted here).
          ensureExternalGhost(e.dataTransfer);
          const { x, y } = localPoint(e as unknown as RPointerEvent);
          const s = store.getSnapshot();
          const world = screenToWorld(s.camera, sizeRef.current.w, sizeRef.current.h, x, y);
          const rs = currentRenderState();
          const hit = rendererRef.current?.hitTest(rs, world.x, world.y) ?? null;
          store.setHover(hit);
          // Over a gallery topic the CARET marks the insertion gap — the same
          // indicator a cell drag uses (the drop lands BETWEEN pictures, so an
          // edge-slot preview would point at the wrong place). The ghost image
          // keeps following the cursor; the caret is the promise.
          const natural = extGhostElRef.current;
          sideDropRef.current = sideDropAt(world.x, world.y, undefined, natural?.naturalWidth ? { w: natural.naturalWidth, h: natural.naturalHeight } : undefined);
          const border = sideDropRef.current;
          const isGallery = !border && !!hit && !!store.doc.node(hit)?.style.gallery;
          if (isGallery) {
            galleryDropRef.current = galleryDropAt(hit!, world.x, world.y);
            // hover may not change between dragover events, so the repaint
            // that draws the caret cannot ride on setHover's notify alone.
            schedule();
          } else {
            galleryDropRef.current = null;
            schedule();
          }
          // Over a node (not a gallery) the ghost SNAPS onto the slot the
          // cursor is nearest to — the exact rect the image will occupy on
          // drop. Elsewhere it keeps following the cursor.
          const el = extGhostElRef.current;
          const rect = canvasRef.current!.getBoundingClientRect();
          const box = border ? rendererRef.current?.nodeWorldRect(rs, border.nodeId) : null;
          if (border?.preview && box && el) {
            // Near a border: the picture hangs where it would land.
            const r = sideDropRect(box, border.side, border.at, border.preview.w, border.preview.h);
            const at = worldToScreen(s.camera, sizeRef.current.w, sizeRef.current.h, r.x, r.y);
            extDropSideRef.current = null;
            el.style.left = `${at.x}px`;
            el.style.top = `${at.y}px`;
            el.style.width = `${r.w * s.camera.scale}px`;
            el.style.height = `${r.h * s.camera.scale}px`;
            return;
          }
          let side: ImageSlot | null = null;
          if (hit && !isGallery && !store.doc.node(hit)?.style.freeform) {
            const r = rendererRef.current?.nodeWorldRect(rs, hit);
            if (r) side = nearestImageSide(r, world.x, world.y);
          }
          extDropSideRef.current = side;
          if (el && extGhostRef.current) {
            if (side && hit) {
              const sr = rendererRef.current?.imageSlotWorldRect(rs, hit, side);
              if (sr) {
                const p1 = worldToScreen(s.camera, sizeRef.current.w, sizeRef.current.h, sr.x, sr.y);
                const p2 = worldToScreen(s.camera, sizeRef.current.w, sizeRef.current.h, sr.x + sr.w, sr.y + sr.h);
                // Canvas-local, like the cursor-following branch below: the
                // ghost is absolutely positioned inside .canvas-wrap, so adding
                // the canvas's viewport offset (rect.left/top) placed it twice
                // as far from the corner as the slot it previews.
                el.style.left = `${p1.x}px`;
                el.style.top = `${p1.y}px`;
                el.style.width = `${p2.x - p1.x}px`;
                el.style.height = `${p2.y - p1.y}px`;
                return;
              }
            }
            el.style.left = `${e.clientX - rect.left + 16}px`;
            el.style.top = `${e.clientY - rect.top + 12}px`;
            el.style.width = "";
            el.style.height = "";
          }
        }}
        onDragLeave={(e) => {
          if (gesture.state.kind !== "node-drag") store.setHover(null);
          // The canvas has no children: relatedTarget is null only when the
          // drag actually leaves the canvas area — clear the ghost then.
          // Moving over the editing overlay (a sibling) keeps the preview.
          if (!e.relatedTarget) clearExternalGhost();
        }}
        onDrop={async (e) => {
          // A shape from the library (T23).
          const shapeId = e.dataTransfer.getData(SHAPE_DRAG_TYPE);
          if (shapeId) {
            e.preventDefault();
            const { x, y } = localPoint(e as unknown as RPointerEvent);
            const world = screenToWorld(store.getSnapshot().camera, sizeRef.current.w, sizeRef.current.h, x, y);
            const target = rendererRef.current?.hitTest(currentRenderState(), world.x, world.y) ?? null;
            store.setHover(null);
            store.setDrop(null);
            if (!target) {
              store.toast("Drop the shape on a topic");
              return trace.ignored("drop:shape", "not over a topic", { shape: shapeId });
            }
            const template = listShapes().find((t) => t.id === shapeId);
            if (!template) return trace.ignored("drop:shape", "shape is no longer in the library", { shape: shapeId });
            store.insertShape(template, target, store.doc.node(target)?.style.freeform ? world : undefined);
            return;
          }
          const webRaw = e.dataTransfer.getData(WEB_ITEM_DRAG_TYPE);
          const border = sideDropRef.current;
          if (webRaw) {
            e.preventDefault();
            clearExternalGhost();
            store.setDrop(null);
            store.setHover(null);
            galleryDropRef.current = null;
            let item: WebItem;
            try {
              item = JSON.parse(webRaw) as WebItem;
            } catch {
              return trace.ignored("drop:web", "unreadable payload");
            }
            const { x, y } = localPoint(e as unknown as RPointerEvent);
            const world = screenToWorld(store.getSnapshot().camera, sizeRef.current.w, sizeRef.current.h, x, y);
            const hit = rendererRef.current?.hitTest(currentRenderState(), world.x, world.y) ?? null;
            const board = imageDropBoard(hit);
            const g = hit ? store.doc.node(hit)?.style.gallery : undefined;
            const at = hit && g ? galleryDropAt(hit, world.x, world.y) : null;
            trace.applied("drop:web", { source: item.source, hit: hit ?? "canvas" });
            await store.placeWebItem(item,
              border && (item.imageUrl || item.thumbUrl) ? { kind: "border", nodeId: border.nodeId, side: border.side, at: border.at }
              : !hit ? { kind: "canvas", x: world.x, y: world.y }
              : board ? { kind: "freeform", nodeId: board, x: world.x, y: world.y }
              : g?.chart && at ? { kind: "chart", nodeId: hit, index: at.index }
              : at ? { kind: "gallery", nodeId: hit, at: at.index, col: at.col }
              : { kind: "topic", nodeId: hit, side: extDropSideRef.current ?? "top" });
            return;
          }
          if (border && acceptsExternalDrop(e.dataTransfer)) {
            e.preventDefault(); clearExternalGhost(); store.setDrop(null); store.setHover(null);
            let files = imageFiles(e.dataTransfer.files);
            const url = files.length === 0 ? firstUriFromList(e.dataTransfer.getData("text/uri-list")) : null;
            if (url) {
              const file = await fetchImageAsFile(url);
              if (!file) return store.toast("Could not load the image from its URL");
              files = [file];
            }
            if (files.length === 0) return store.toast("Drop an image file or a browser image on a topic");
            const res = await store.attachSideImageFiles(border.nodeId, files, border.side, border.at);
            if (!res.ok) store.toast(res.reason ?? "Could not import image");
            return;
          }
          const point = localPoint(e as unknown as RPointerEvent);
          const dropWorld = screenToWorld(store.getSnapshot().camera, sizeRef.current.w, sizeRef.current.h, point.x, point.y);
          const dropHit = rendererRef.current?.hitTest(currentRenderState(), dropWorld.x, dropWorld.y);
          const canvasId = imageDropBoard(dropHit ?? null);
          if (canvasId) {
            e.preventDefault(); clearExternalGhost(); store.setDrop(null); store.setHover(null);
            let files = imageFiles(e.dataTransfer.files);
            const url = firstUriFromList(e.dataTransfer.getData("text/uri-list"));
            if (files.length === 0 && url) {
              const file = await fetchImageAsFile(url);
              if (file) files = [file];
            }
            if (files.length) {
              await store.addFreeformImageFiles(canvasId, files, dropWorld.x, dropWorld.y);
            } else {
              const text = e.dataTransfer.getData("text/plain");
              if (text) store.createFreeformItem(canvasId, dropWorld.x, dropWorld.y, text);
            }
            return;
          }
          // External sources: an OS file (Explorer, or a browser image that
          // Chromium materializes as a temp file) OR a browser image URL
          // (text/uri-list, the only payload some browsers hand over).
          if (!acceptsExternalDrop(e.dataTransfer)) return;
          e.preventDefault();
          clearExternalGhost();
          const { x, y } = localPoint(e as unknown as RPointerEvent);
          const world = screenToWorld(store.getSnapshot().camera, sizeRef.current.w, sizeRef.current.h, x, y);
          const target = rendererRef.current?.hitTest(currentRenderState(), world.x, world.y) ?? null;
          const side = extDropSideRef.current ?? "top";
          store.setHover(null);
          if (!target) {
            store.toast("Drop the image on a topic");
            return;
          }
          // A topic that already IS a gallery takes the files into its grid,
          // at the gap under the cursor. ALL dropped image files go in at
          // once, as ONE undo step: addGalleryImageFilesAt imports through a
          // single setStyle, so this is one call, not one call per file.
          if (store.doc.node(target)?.style.gallery) {
            let files = imageFiles(e.dataTransfer.files);
            if (files.length === 0) {
              // Browser image URL payloads (text/uri-list) carry no File.
              const url = firstUriFromList(e.dataTransfer.getData("text/uri-list"));
              if (!url) {
                store.toast("Drop an image file or a browser image on a topic");
                return;
              }
              const file = await fetchImageAsFile(url);
              if (!file) {
                store.toast("Could not load the image from its URL");
                return;
              }
              files = [file];
            }
            const at = galleryDropAt(target, world.x, world.y);
            const res = await store.addGalleryImageFilesAt(target, files, at.index, at.col);
            if (res.added === 0) store.toast(res.reason ?? "Could not import image");
            return;
          }
          // Topics without a grid keep the original slot behaviour, for one
          // image — the edge slots are per-picture, not a list.
          let file = firstImageFile(e.dataTransfer.files);
          if (!file) {
            const url = firstUriFromList(e.dataTransfer.getData("text/uri-list"));
            if (!url) {
              store.toast("Drop an image file or a browser image on a topic");
              return;
            }
            file = await fetchImageAsFile(url);
            if (!file) {
              store.toast("Could not load the image from its URL");
              return;
            }
          }
          const res = await store.attachImageFile(target, file, side);
          if (!res.ok) store.toast(res.reason ?? "Could not import image");
        }}
      />
      <canvas
        ref={overlayCanvasRef}
        className="canvas"
        style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
      />
      {state.relFrom && <div className="rel-pending">Click a target topic to link — Esc cancels</div>}
      {extGhostSrc && <img ref={extGhostElRef} className="ext-drop-ghost" src={extGhostSrc} alt="" draggable={false} />}
      {marquee && (
        <div
          className="marquee"
          style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }}
        />
      )}
      {editStyle && state.editingId && (
        <RichEditor
          key={state.editingId}
          node={store.doc.node(state.editingId)!}
          style={editStyle}
          scale={state.camera.scale}
          colors={editColors}
        />
      )}
      {ffInsert && <FreeformInsertMenu at={ffInsert} bounds={sizeRef.current} onClose={closeFfInsert} />}
      {store.sheet.structure.structureType === "diagram" && (
        <DiagramPalette toWorld={paletteToWorld} viewCenter={paletteViewCenter} />
      )}
      {groupMenu && (
        <GroupContextMenu
          key={groupMenu.groupId}
          menu={groupMenu}
          onClose={() => setGroupMenu(null)}
          onRename={() => setGroupTitleEdit(groupMenu.groupId)}
        />
      )}
      {ctxMenu && <NodeContextMenu key={`${ctxMenu.nodeId}:${ctxMenu.cell ?? ""}`} menu={ctxMenu} onClose={() => setCtxMenu(null)} />}
      {captionField}
    </div>
  );
}
