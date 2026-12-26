/**
 * Layout engine (pure, framework-free).
 *
 * Observable layout behavior (see docs/ARCHITECTURE.md):
 *   1. every topic has an extent (text + padding + shape) — measured with the
 *      SAME measurer the renderer uses;
 *   2. a topic + its descendants form a block;
 *   3. children STRADDLE the parent box: the block is split so some children
 *      sit above and some below the parent, always with a guaranteed gap —
 *      no child can ever overlap its parent, and growing a topic's own title
 *      pushes its neighbors apart;
 *   4. any deep change grows the block, which redistributes siblings and
 *      propagates up to the root — a full recompute on change.
 *
 * Auto positions are returned as a Map and written back by applyLayout, which
 * never overwrites manual positions unless forced.
 *
 * Strategies:
 *  - mindmap: root centered; root children split LEFT/RIGHT by total subtree
 *    height (autoBalance), each side straddles the root box vertically;
 *    every branch keeps its side.
 *  - logic / tree / org / timeline: children stack right (horizontal) or
 *    below (vertical).
 *  - freeform: nothing — manual positions only.
 */
import { freeformOwner, freeformOffset } from "../core/freeform";
import { clampOrbit, isOrbit } from "../core/orbit";
import { groupLabel, groupRuns, type MindNode, type Sheet } from "../core/types";
import { CHART_NOTE_GAP, GROUP_LABEL_H, GROUP_PAD, imageResolver, measureNode, positionedImageSlots, type TextMeasurer } from "./measure";
import { chartSlotNote, freeformNote } from "../core/chartNotes";
import { connectorCovers, SIDE_IMAGE_CLEAR, sideOutsets, type Outsets } from "./sideImages";

export { imageResolver, measureNode } from "./measure";
export type { Extent, TextMeasurer } from "./measure";

/**
 * Fixed spacing, XMind-like (measured on XMind 2026-10-24: ~50 px from the
 * root to its main topics and ~30 px deeper; ~40 px between main branches and
 * ~10 px between subtopics). Not user-adjustable.
 */
export const LEVEL_GAP_ROOT = 50;
export const LEVEL_GAP = 30;
export const SIBLING_GAP_ROOT = 40;
export const SIBLING_GAP = 10;
/** Diagram mode (draw.io-like): room for the arrows between shapes. */
export const DIAGRAM_LEVEL_GAP = 60;
export const DIAGRAM_SIBLING_GAP = 30;

export interface LayoutResult {
  positions: Map<string, { x: number; y: number }>;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export function layoutSheet(sheet: Sheet, force = false, measurer?: TextMeasurer): LayoutResult {
  const positions = new Map<string, { x: number; y: number }>();
  const st = sheet.structure;
  const root = sheet.nodes[sheet.rootNodeId];
  if (!root) return { positions, bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 } };

  // Nodes with images must be measured with the sheet's attachment cards or
  // the layout would place them at text-only size (invariant I9).
  const resolveImage = imageResolver(sheet);
  /**
   * One measurement per node per run.
   *
   * The traversal asks for a node's size from several places — subtree height,
   * subtree width, the placement pass — and measured 187,592 times for 8,001
   * nodes, twenty-three times each. A cache inside measureTopic made each of
   * those cheap but could not make them go away, and the sum was still ~120ms
   * of a ~190ms layout.
   *
   * Keyed by id, thrown away with the run: within ONE layout the document
   * cannot change, so this cannot go stale by construction.
   */
  const extents = new Map<string, { w: number; h: number }>();
  const size = (n: MindNode): { w: number; h: number } => {
    let e = extents.get(n.id);
    if (e === undefined) {
      e = measureNode(n, measurer, resolveImage);
      extents.set(n.id, e);
    }
    return e;
  };
  /** Room taken by pictures on a topic's border, and the part on its connectors. */
  const NO_SIDES = { out: { left: 0, right: 0, top: 0, bottom: 0 }, cover: { left: 0, right: 0, top: 0, bottom: 0 } };
  const sideRoom = new Map<string, { out: Outsets; cover: Outsets }>();
  const sides = (n: MindNode): { out: Outsets; cover: Outsets } => {
    if (!n.style.sideImages) return NO_SIDES;
    let s = sideRoom.get(n.id);
    if (!s) sideRoom.set(n.id, (s = { out: sideOutsets(size(n), n, resolveImage), cover: connectorCovers(size(n), n, resolveImage) }));
    return s;
  };
  /**
   * The gap between a parent and a child, going from the parent's side `from`
   * to the child's side `to`. A picture on the connector's end pushes the
   * child away by its whole depth, so the line keeps its length; one beside
   * it only has to clear the other column.
   */
  const gapTo = (parent: MindNode, kid: MindNode, from: keyof Outsets, to: keyof Outsets): number => {
    const base = levelGap(parent.id);
    if (!parent.style.sideImages && !kid.style.sideImages) return base;
    const p = sides(parent), k = sides(kid);
    const deep = p.out[from] + k.out[to];
    return Math.max(base + p.cover[from] + k.cover[to], deep > 0 ? deep + SIDE_IMAGE_CLEAR : 0);
  };
  /** Distance from a topic to its children's column (or row). */
  const diagram = st.structureType === "diagram";
  const levelGap = (parentId: string): number => (diagram ? DIAGRAM_LEVEL_GAP : parentId === sheet.rootNodeId ? LEVEL_GAP_ROOT : LEVEL_GAP);
  /** Distance between sibling branches under `parentId`. */
  const siblingGap = (parentId: string): number => (diagram ? DIAGRAM_SIBLING_GAP : parentId === sheet.rootNodeId ? SIBLING_GAP_ROOT : SIBLING_GAP);

  /**
   * The children that take a slot in the branch. Gravitating ones
   * (Style.orbit) sit on their parent's box instead: placeOrbits.
   */
  const kidsOf = (n: MindNode): MindNode[] =>
    n.childrenIds.map((c) => sheet.nodes[c]).filter((c): c is MindNode => !!c && !(c.style.orbit && isOrbit(sheet, c)));
  /** No branch to lay out under `n`: a canvas, folded, or only gravitating children. */
  const leaf = (n: MindNode): boolean => n.style.freeform || n.collapsed || kidsOf(n).length === 0;

  const isAuto = (id: string): boolean => {
    const n = sheet.nodes[id];
    return !!n && (force || !n.position.manual);
  };

  const cacheH = new Map<string, number>();
  const cacheW = new Map<string, number>();

  // Room for group boundaries (G5). In every column a group's members sit
  // in, the first member gets the space above the box (pad + half the title
  // tab) and the last the space below, so the box clears the neighbouring
  // topics. A group of cousins opens room in each parent's column; the tab
  // room goes to each of them because which one ends up topmost is only
  // known after layout. Nested groups add up, which keeps an inner box off
  // the outer one's line. `before`/`after` run along the stacking axis —
  // vertical for columns, horizontal for the "down" layouts.
  const marginBefore = new Map<string, number>();
  const marginAfter = new Map<string, number>();
  for (const g of sheet.boundaries) {
    if (g.link) continue; // a link is invisible: no room, no cut
    for (const run of groupRuns(sheet, g)) {
      if (run.members.length === 0) continue;
      const first = run.members[0];
      const last = run.members[run.members.length - 1];
      marginBefore.set(first, (marginBefore.get(first) ?? 0) + GROUP_PAD + (groupLabel(g) ? GROUP_LABEL_H / 2 : 0));
      marginAfter.set(last, (marginAfter.get(last) ?? 0) + GROUP_PAD);
    }
  }
  const groupBefore = (id: string): number => marginBefore.get(id) ?? 0;
  const groupAfter = (id: string): number => marginAfter.get(id) ?? 0;
  // Pictures on the border that stick out of the topic's own branch.
  const inRows = st.structureType !== "mindmap" && st.orientation !== "horizontal";
  const spill = (id: string, end: "start" | "end"): number => {
    const n = sheet.nodes[id];
    if (!n?.style.sideImages) return 0;
    const o = sides(n).out;
    return inRows
      ? Math.max(0, size(n).w / 2 + (end === "start" ? o.left : o.right) - subtreeWidth(id) / 2)
      : Math.max(0, size(n).h / 2 + (end === "start" ? o.top : o.bottom) - subtreeHeight(id) / 2);
  };
  const before = (id: string): number => groupBefore(id) + spill(id, "start");
  const after = (id: string): number => groupAfter(id) + spill(id, "end");
  /** A child's share of its parent's column: its branch plus group room. */
  const slotH = (id: string): number => before(id) + subtreeHeight(id) + after(id);
  const slotW = (id: string): number => before(id) + subtreeWidth(id) + after(id);

  /**
   * A branch's height with no border pictures in it. Which side a branch goes
   * to is decided with this: sliding or resizing a picture must nudge topics,
   * never send a branch across the map.
   */
  const anySides = Object.values(sheet.nodes).some((n) => n.style.sideImages);
  const bareCache = new Map<string, number>();
  const bareSlotH = (id: string): number => {
    if (!anySides) return slotH(id);
    let v = bareCache.get(id);
    if (v === undefined) {
      const n = sheet.nodes[id];
      if (!n) return 0;
      const h = size(n).h, kids = leaf(n) ? [] : kidsOf(n), k = kids.length, gap = siblingGap(id);
      const sum = kids.reduce((t, kid) => t + bareSlotH(kid.id), 0);
      // As in subtreeHeight: a column beside the topic, or a stack round it.
      const block = k === 0 ? h
        : st.structureType === "mindmap" || diagram ? Math.max(h, sum + gap * (k - 1))
        : sum + h + gap * (k === 1 ? 2 : k);
      bareCache.set(id, (v = groupBefore(id) + block + groupAfter(id)));
    }
    return v;
  };

  /**
   * Vertical placement of `kids` around a parent box of height `parentH`.
   * Children are split into an above group and a below group (balanced by
   * total height) separated from the parent by the sibling gap. Returns each
   * child's center Y relative to the parent center, plus the total block height.
   */
  const stacked = (parentId: string, kids: MindNode[], parentH: number): { centers: Map<string, number>; blockH: number } => {
    const gap = siblingGap(parentId);
    const k = kids.length;
    const blocks = kids.map((kid) => slotH(kid.id));
    const bare = kids.map((kid) => bareSlotH(kid.id));
    const groupTotal = (from: number, to: number, of = blocks): number => {
      if (from >= to) return 0;
      let t = 0;
      for (let i = from; i < to; i++) t += of[i];
      return t + gap * (to - from - 1);
    };
    // choose the above-count that balances the two groups (first minimal diff
    // → children lean below the parent, Xmind-style)
    let best = 0;
    let bestDiff = Infinity;
    for (let ac = 0; ac <= k; ac++) {
      const diff = Math.abs(groupTotal(0, ac, bare) - groupTotal(ac, k, bare));
      if (diff < bestDiff) {
        bestDiff = diff;
        best = ac;
      }
    }
    const aboveTotal = groupTotal(0, best);
    const belowTotal = groupTotal(best, k);
    const out = sides(sheet.nodes[parentId]).out;
    const blockH = aboveTotal + gap + out.top + parentH + out.bottom + gap + belowTotal;

    const centers = new Map<string, number>();
    let y = -parentH / 2 - out.top - gap - aboveTotal; // top of the above group
    for (let i = 0; i < best; i++) {
      centers.set(kids[i].id, y + before(kids[i].id) + subtreeHeight(kids[i].id) / 2);
      y += blocks[i] + gap;
    }
    y = parentH / 2 + out.bottom + gap; // top of the below group
    for (let i = best; i < k; i++) {
      centers.set(kids[i].id, y + before(kids[i].id) + subtreeHeight(kids[i].id) / 2);
      y += blocks[i] + gap;
    }
    return { centers, blockH };
  };

  const subtreeHeight = (id: string): number => {
    const cached = cacheH.get(id);
    if (cached !== undefined) return cached;
    const n = sheet.nodes[id];
    if (!n) return 0;
    const h = size(n).h;
    if (leaf(n)) {
      cacheH.set(id, h);
      return h;
    }
    const kids = kidsOf(n);
    // In a mind map, descendants of a non-central topic run in a vertical
    // column beside that topic. The topic is therefore centered against the
    // child column, not surrounded by the root-style straddle gaps. Using
    // `stacked()` here overestimates every branch and makes the placement
    // code's actual geometry disagree with the block height used for balance.
    const childColumnH = kids.reduce((acc, kid) => acc + slotH(kid.id), 0) + siblingGap(id) * Math.max(0, kids.length - 1);
    // Diagram trees use the same contiguous column, centred on the parent.
    const blockH = st.structureType === "mindmap" || diagram ? Math.max(h, childColumnH) : stacked(id, kids, h).blockH;
    cacheH.set(id, blockH);
    return blockH;
  };

  const subtreeWidth = (id: string): number => {
    const cached = cacheW.get(id);
    if (cached !== undefined) return cached;
    const n = sheet.nodes[id];
    if (!n) return 0;
    const w = size(n).w;
    if (leaf(n)) {
      cacheW.set(id, w);
      return w;
    }
    const kids = kidsOf(n);
    const childWidths = kids.map((kid) => slotW(kid.id));
    const blockW = Math.max(w, childWidths.reduce((acc, v) => acc + v, 0) + siblingGap(id) * Math.max(0, kids.length - 1));
    cacheW.set(id, blockW);
    return blockW;
  };

  if (st.structureType === "freeform") {
    for (const n of Object.values(sheet.nodes)) {
      if (force || n.position.manual) positions.set(n.id, { x: n.position.x, y: n.position.y });
    }
    placeFreeformContents();
    const bounds = boundsOf(positions, sheet, size, sides);
    placeChartNotes();
    return { positions, bounds };
  }

  if (diagram) {
    // draw.io-like: every top-level shape (the root and each floating topic)
    // stays exactly where it was put, and the shapes Tab grew from it form a
    // tree beside it. A dragged shape is manual: it keeps its spot and its
    // own subtree follows it (placeHierarchical anchors on manual nodes).
    const dir = st.orientation === "vertical" ? "down" : "right";
    for (const n of Object.values(sheet.nodes)) {
      if (n.parentId !== null && n.id !== root.id) continue;
      if (freeformOwner(sheet, n.id)) continue;
      const { w, h } = size(n);
      placeHierarchical(n.id, n.position.x + w / 2, n.position.y + h / 2, dir);
      positions.set(n.id, { x: n.position.x, y: n.position.y });
    }
  } else if (st.structureType === "mindmap") {
    const rootPos = isAuto(root.id)
      ? { x: 0, y: 0 }
      : { x: root.position.x + size(root).w / 2, y: root.position.y + size(root).h / 2 };
    placeMindmap(root.id, rootPos.x, rootPos.y, 0);
  } else {
    placeHierarchical(root.id, 0, 0, st.orientation === "horizontal" ? "right" : "down");
  }

  if (st.structureType === "mindmap") resolveIntersections(root.id);
  if (!diagram) placeOrbits();
  placeFreeformContents();

  // Bounds first: a note is drawn only while it is open, so it must not
  // widen what "fit to screen" frames.
  const bounds = boundsOf(positions, sheet, size, sides);
  placeChartNotes();
  return { positions, bounds };

  /**
   * Chart slot notes (`Style.chartNote`) hang just right of their slot,
   * level with its top. Always placed, open or not, so opening one is a
   * repaint and never a relayout. Manual positions do not apply: a note
   * belongs to its slot and follows it wherever the chart goes.
   */
  function placeChartNotes(): void {
    for (const chart of Object.values(sheet.nodes)) {
      const g = chart.style.gallery;
      if (!g?.chart || !g.items.some((it) => it.noteId)) continue;
      const at = positions.get(chart.id) ?? chart.position;
      const { w, h } = size(chart);
      const { cells } = positionedImageSlots({ x: at.x, y: at.y, w, h }, chart, resolveImage);
      cells.forEach((c, i) => {
        const note = chartSlotNote(sheet, chart.id, i);
        if (!note) return;
        const at = { x: c.x + c.w + CHART_NOTE_GAP, y: c.y };
        positions.set(note.id, at);
        // Its subtopics branch to the right of it, like any non-root branch.
        // The note itself stays pinned to the slot whatever its stored
        // position says, so the column is laid out from `at`.
        const { w: nw, h: nh } = size(note);
        if (note.childrenIds.length > 0) placeMindmap(note.id, at.x + nw / 2, at.y + nh / 2, 1);
        positions.set(note.id, at);
      });
    }
    // A freeform canvas's note hangs right of the canvas, level with its top.
    for (const canvas of Object.values(sheet.nodes)) {
      const note = canvas.style.freeform ? freeformNote(sheet, canvas.id) : null;
      if (!note) continue;
      const origin = positions.get(canvas.id) ?? canvas.position;
      const at = { x: origin.x + size(canvas).w + CHART_NOTE_GAP, y: origin.y };
      positions.set(note.id, at);
      const { w: nw, h: nh } = size(note);
      if (note.childrenIds.length > 0) placeMindmap(note.id, at.x + nw / 2, at.y + nh / 2, 1);
      positions.set(note.id, at);
    }
  }

  /**
   * Gravitating children (Style.orbit) go onto their parent's box, at their
   * stored offset clamped to the 2/3 rule against the CURRENT sizes (the
   * parent may have shrunk since). Their own ordinary children branch out
   * beside them, on the side of the parent they lean to. Parents first, so
   * a gravitating topic's own gravitating children follow it.
   */
  function placeOrbits(): void {
    const dir = st.orientation === "horizontal" ? "right" : "down";
    const visit = (id: string, hops: number): void => {
      const parent = sheet.nodes[id];
      if (!parent || parent.collapsed || parent.style.freeform || hops > 4096) return;
      const origin = positions.get(id) ?? parent.position;
      const ps = size(parent);
      for (const childId of parent.childrenIds) {
        const kid = sheet.nodes[childId];
        if (!kid) continue;
        if (kid.style.orbit && isOrbit(sheet, kid)) {
          const ks = size(kid);
          const off = clampOrbit(kid.style.orbit, ps, ks);
          const at = { x: origin.x + off.x, y: origin.y + off.y };
          if (kidsOf(kid).length > 0 && !kid.collapsed) {
            const cx = at.x + ks.w / 2, cy = at.y + ks.h / 2;
            if (st.structureType === "mindmap") placeMindmap(kid.id, cx, cy, cx >= origin.x + ps.w / 2 ? 1 : -1);
            else placeHierarchical(kid.id, cx, cy, dir);
            // Placed from the CENTRE given above whatever the pin says.
            const now = positions.get(kid.id);
            if (now && (now.x !== at.x || now.y !== at.y)) shiftPlaced(kid.id, at.x - now.x, at.y - now.y);
          }
          positions.set(kid.id, at);
        }
        visit(childId, hops + 1);
      }
    };
    /** Move an already-placed branch (not its gravitating children: visit follows). */
    const shiftPlaced = (id: string, dx: number, dy: number): void => {
      const n = sheet.nodes[id];
      const p = positions.get(id);
      if (!n || !p) return;
      positions.set(id, { x: p.x + dx, y: p.y + dy });
      if (!n.collapsed) for (const kid of kidsOf(n)) shiftPlaced(kid.id, dx, dy);
    };
    visit(root.id, 0);
    for (const n of Object.values(sheet.nodes)) if (!n.parentId && n.id !== root.id) visit(n.id, 0);
  }

  function placeFreeformContents(): void {
    // Content coordinates are local to their parent, unaffected by auto layout.
    const placeContents = (id: string): void => {
      const parent = sheet.nodes[id];
      if (!parent || parent.collapsed) return;
      const origin = positions.get(id) ?? parent.position;
      parent.childrenIds.forEach((childId, index) => {
        const child = sheet.nodes[childId];
        if (!child) return;
        const offset = freeformOffset(child, index);
        positions.set(childId, { x: origin.x + offset.x, y: origin.y + offset.y });
        placeContents(childId);
      });
    };
    for (const n of Object.values(sheet.nodes)) {
      if (n.style.freeform && !freeformOwner(sheet, n.id)) placeContents(n.id);
    }
  }

  // -- recursive placers ---------------------------------------------------

  function placeMindmap(id: string, cx: number, cy: number, side: -1 | 0 | 1): void {
    const n = sheet.nodes[id];
    if (!n) return;
    const { w, h } = size(n);
    positions.set(id, isAuto(id) ? { x: cx - w / 2, y: cy - h / 2 } : { x: n.position.x, y: n.position.y });

    if (leaf(n)) return;
    const kids = kidsOf(n);

    if (side === 0) {
      const manualKids = kids.filter((k) => !isAuto(k.id));
      const autoKids = kids.filter((k) => isAuto(k.id));

      const childSide = (kid: MindNode): -1 | 1 => {
        const existing = positions.get(kid.id);
        const p = existing ?? { x: kid.position.x, y: kid.position.y };
        return p.x + size(kid).w / 2 >= cx ? 1 : -1;
      };

      for (const kid of manualKids) {
        const { w: kw, h: kh } = size(kid);
        placeMindmap(kid.id, kid.position.x + kw / 2, kid.position.y + kh / 2, childSide(kid));
      }

      if (autoKids.length === 0) return;

      let rightGroup: MindNode[];
      let leftGroup: MindNode[];
      if (manualKids.length > 0) {
        rightGroup = autoKids.filter((k) => childSide(k) === 1);
        leftGroup = autoKids.filter((k) => childSide(k) === -1);
        if (rightGroup.length + leftGroup.length !== autoKids.length) {
          rightGroup = autoKids;
          leftGroup = [];
        }
      } else {
        let rightCount = autoKids.length;
        if (st.autoBalance && autoKids.length > 1) {
          const heights = autoKids.map((k) => bareSlotH(k.id));
          const total = heights.reduce((a, b) => a + b, 0);
          // A group must land on ONE side of the root: split across it, its
          // box would span the whole map. Members count by the main branch
          // they hang from, so a group of cousins keeps its branches together.
          const branchIndex = (m: string): number => {
            let cur: string | null = m;
            for (let hops = 0; cur && hops < 256; hops++) {
              const node: MindNode | undefined = sheet.nodes[cur];
              if (!node) return -1;
              if (node.parentId === id) return autoKids.findIndex((k) => k.id === cur);
              cur = node.parentId;
            }
            return -1;
          };
          const noCut = new Set<number>();
          for (const g of sheet.boundaries) {
            if (g.link) continue; // a link is invisible: no room, no cut
            const idx = g.memberIds.map(branchIndex).filter((i) => i >= 0);
            if (idx.length < 2) continue;
            for (let c = Math.min(...idx) + 1; c <= Math.max(...idx); c++) noCut.add(c);
          }
          let acc = 0;
          let bestDiff = Infinity;
          let best = autoKids.length;
          for (let i = 0; i < autoKids.length - 1; i++) {
            acc += heights[i];
            if (noCut.has(i + 1)) continue;
            const diff = Math.abs(total - 2 * acc);
            if (diff < bestDiff) {
              bestDiff = diff;
              best = i + 1;
            }
          }
          rightCount = best;
        }
        rightGroup = autoKids.slice(0, rightCount);
        leftGroup = autoKids.slice(rightCount);
      }
      for (const group of [rightGroup, leftGroup]) {
        if (group.length === 0) continue;
        const sideSign: -1 | 1 = group === rightGroup ? 1 : -1;
        const { centers } = stacked(id, group, h);
        for (const kid of group) {
          placeMindmap(kid.id, cx + sideSign * (w / 2 + gapTo(n, kid, sideSign > 0 ? "right" : "left", sideSign > 0 ? "left" : "right") + size(kid).w / 2), cy + centers.get(kid.id)!, sideSign);
        }
      }
    } else {
      // XMind behavior: for non-root branches, children are laid out in a
      // sequential top-to-bottom column centered on the parent's center.
      // Also, if the parent has a manual position, use its actual coordinates
      // so dragged parents correctly anchor their children.
      const parentNode = sheet.nodes[id];
      const parentSize = { w, h };
      const currentCx = !isAuto(id) && parentNode ? parentNode.position.x + parentSize.w / 2 : cx;
      const currentCy = !isAuto(id) && parentNode ? parentNode.position.y + parentSize.h / 2 : cy;

      const totalKidsH = kids.reduce((acc, kid) => acc + slotH(kid.id), 0) + siblingGap(id) * Math.max(0, kids.length - 1);
      let yCursor = currentCy - totalKidsH / 2;
      for (const kid of kids) {
        const ke = size(kid);
        const kidCy = yCursor + before(kid.id) + subtreeHeight(kid.id) / 2;
        placeMindmap(kid.id, currentCx + side * (w / 2 + gapTo(n, kid, side > 0 ? "right" : "left", side > 0 ? "left" : "right") + ke.w / 2), kidCy, side);
        yCursor += slotH(kid.id) + siblingGap(id);
      }
    }
  }

  function placeHierarchical(id: string, cx: number, cy: number, dir: "right" | "down"): void {
    const n = sheet.nodes[id];
    if (!n) return;
    const { w, h } = size(n);
    positions.set(id, isAuto(id) ? { x: cx - w / 2, y: cy - h / 2 } : { x: n.position.x, y: n.position.y });
    // A dragged (manual) topic anchors its children where it actually IS, as
    // the mindmap layout already does: laying them out from the auto slot it
    // was dragged away from left them behind, on short, crooked connectors.
    if (!isAuto(id)) {
      cx = n.position.x + w / 2;
      cy = n.position.y + h / 2;
    }

    if (leaf(n)) return;
    const kids = kidsOf(n);

    if (dir === "right" && diagram) {
      // One column beside the parent, centred on it (draw.io tree layout):
      // no gap around the parent's own height as the straddle leaves.
      const total = kids.reduce((acc, kid) => acc + slotH(kid.id), 0) + siblingGap(id) * Math.max(0, kids.length - 1);
      let y = cy - total / 2;
      for (const kid of kids) {
        placeHierarchical(kid.id, cx + w / 2 + levelGap(id) + size(kid).w / 2, y + before(kid.id) + subtreeHeight(kid.id) / 2, dir);
        y += slotH(kid.id) + siblingGap(id);
      }
    } else if (dir === "right") {
      const { centers } = stacked(id, kids, h);
      for (const kid of kids) {
        placeHierarchical(kid.id, cx + w / 2 + gapTo(n, kid, "right", "left") + size(kid).w / 2, cy + centers.get(kid.id)!, dir);
      }
    } else {
      const widths = kids.map((kid) => slotW(kid.id));
      const totalW = widths.reduce((acc, v) => acc + v, 0) + siblingGap(id) * Math.max(0, kids.length - 1);
      let cursor = cx - totalW / 2;
      for (let i = 0; i < kids.length; i++) {
        const kid = kids[i];
        const sw = widths[i];
        placeHierarchical(kid.id, cursor + before(kid.id) + subtreeWidth(kid.id) / 2, cy + h / 2 + gapTo(n, kid, "bottom", "top") + size(kid).h / 2, dir);
        cursor += sw + siblingGap(id);
      }
    }
  }

  /** Resolve vertical collisions without moving manually positioned anchors. */
  function resolveIntersections(rootId: string): void {
    const branchBounds = (id: string): { minY: number; maxY: number } => {
      let minY = Infinity;
      let maxY = -Infinity;
      const visit = (nodeId: string): void => {
        const node = sheet.nodes[nodeId];
        if (!node) return;
        const p = positions.get(nodeId) ?? { x: node.position.x, y: node.position.y };
        const h = size(node).h;
        const out = sides(node).out;
        minY = Math.min(minY, p.y - out.top);
        maxY = Math.max(maxY, p.y + h + out.bottom);
        if (!node.collapsed && !node.style.freeform) for (const kid of kidsOf(node)) visit(kid.id);
      };
      visit(id);
      // The group room counts as part of the branch, or the collision pass
      // would slide a neighbour back into the space the stacking reserved.
      return { minY: minY - groupBefore(id), maxY: maxY + groupAfter(id) };
    };

    const shiftAutoSubtree = (id: string, dy: number): void => {
      const node = sheet.nodes[id];
      if (!node) return;
      if (isAuto(id)) {
        const p = positions.get(id) ?? { x: node.position.x, y: node.position.y };
        positions.set(id, { x: p.x, y: p.y + dy });
      }
      if (!node.collapsed && !node.style.freeform) for (const kid of kidsOf(node)) shiftAutoSubtree(kid.id, dy);
    };

    const resolveNode = (parentId: string): void => {
      const parent = sheet.nodes[parentId];
      if (!parent || parent.collapsed || parent.style.freeform) return;
      const slotted = kidsOf(parent);
      for (const kid of slotted) resolveNode(kid.id);
      const children = slotted.filter((n) => positions.has(n.id));
      if (children.length < 2) return;

      const parentPosition = positions.get(parentId) ?? { x: parent.position.x, y: parent.position.y };
      const parentCenterX = parentPosition.x + size(parent).w / 2;
      const parentCenterY = parentPosition.y + size(parent).h / 2;
      const groups: MindNode[][] = st.structureType === "mindmap" && parentId === rootId
        ? [
            children.filter((child) => {
              const p = positions.get(child.id)!;
              return p.x + size(child).w / 2 < parentCenterX;
            }),
            children.filter((child) => {
              const p = positions.get(child.id)!;
              return p.x + size(child).w / 2 >= parentCenterX;
            }),
          ]
        : [children];

      const gap = siblingGap(parentId);
      for (const group of groups) {
        for (let pass = 0; pass < group.length * 3; pass++) {
          // branchBounds walks a whole branch. It used to run inside the sort
          // comparator (k·log k walks per pass) and twice per neighbour pair;
          // now each branch is walked once to sort and once per pair, and
          // again only after it moved. Same results: a branch's bounds depend
          // on its own subtree alone, and shifting one branch leaves every
          // other branch's bounds as they were.
          const bounds = new Map(group.map((m) => [m.id, branchBounds(m.id)]));
          group.sort((a, b) => bounds.get(a.id)!.minY - bounds.get(b.id)!.minY);
          let changed = false;
          let previousBounds = bounds.get(group[0].id)!;
          for (let i = 1; i < group.length; i++) {
            const previous = group[i - 1];
            const current = group[i];
            let currentBounds = bounds.get(current.id)!;
            const overlap = previousBounds.maxY + gap - currentBounds.minY;
            if (overlap > 0) {
              const currentCenter = (currentBounds.minY + currentBounds.maxY) / 2;
              if (isAuto(current.id)) {
                shiftAutoSubtree(current.id, currentCenter < parentCenterY ? -overlap : overlap);
                currentBounds = branchBounds(current.id);
                changed = true;
              } else if (isAuto(previous.id)) {
                const previousCenter = (previousBounds.minY + previousBounds.maxY) / 2;
                shiftAutoSubtree(previous.id, previousCenter < parentCenterY ? -overlap : overlap);
                changed = true;
              }
            }
            previousBounds = currentBounds;
          }
          if (!changed) break;
        }
      }
    };
    resolveNode(rootId);
  }
}

function boundsOf(
  positions: Map<string, { x: number; y: number }>,
  sheet: Sheet,
  size: (n: MindNode) => { w: number; h: number },
  sides: (n: MindNode) => { out: Outsets },
): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [id, p] of positions.entries()) {
    const n = sheet.nodes[id];
    if (!n) continue;
    const { w, h } = size(n);
    const { out } = sides(n);
    minX = Math.min(minX, p.x - out.left);
    minY = Math.min(minY, p.y - out.top);
    maxX = Math.max(maxX, p.x + w + out.right);
    maxY = Math.max(maxY, p.y + h + out.bottom);
  }
  if (!isFinite(minX)) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  return { minX, minY, maxX, maxY };
}

/** Apply a layout result onto the sheet (auto nodes only, or all if force). */
export function applyLayout(sheet: Sheet, force: boolean, measurer?: TextMeasurer, clearManual = false): void {
  const result = layoutSheet(sheet, force, measurer);
  for (const [id, p] of result.positions) {
    const n = sheet.nodes[id];
    if (!n) continue;
    if (clearManual || force || !n.position.manual || freeformOwner(sheet, id) || n.style.chartNote) {
      n.position = {
        x: p.x,
        y: p.y,
        manual: clearManual ? false : n.position.manual,
        ...(!clearManual && n.position.offsetX !== undefined ? { offsetX: n.position.offsetX } : {}),
        ...(!clearManual && n.position.offsetY !== undefined ? { offsetY: n.position.offsetY } : {}),
      };
    }
  }
}
