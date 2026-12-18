/**
 * DocumentModel — read-side helpers over the schema.
 *
 * This class is pure data logic: no rendering, no I/O. It is the seam where
 * the Rust document engine will later plug in (same schema, same invariants).
 */
import {
  DEFAULT_STRUCTURE,
  FONT_DEFAULTS_VERSION,
  SCHEMA_VERSION,
  TOPIC_FONT_SIZE,
  TOPIC_FONT_WEIGHT,
  type MindNode,
  type NodeType,
  type RnodeDocument,
  type Sheet,
  type Style,
  type TaskInfo,
} from "./types";

export function uid(prefix = "n"): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export class DocumentModel {
  readonly doc: RnodeDocument;

  constructor(doc: RnodeDocument) {
    this.doc = doc;
    if (doc.sheets.length === 0) throw new Error("document must contain at least one sheet");
  }

  // -- sheet --------------------------------------------------------------

  get sheet(): Sheet {
    return this.doc.sheets[0];
  }

  get rootNode(): MindNode {
    const n = this.sheet.nodes[this.sheet.rootNodeId];
    if (!n) throw new Error("sheet root node missing");
    return n;
  }

  node(id: string): MindNode | undefined {
    return this.sheet.nodes[id];
  }

  requireNode(id: string): MindNode {
    const n = this.node(id);
    if (!n) throw new Error(`missing node ${id}`);
    return n;
  }

  // -- tree walks ---------------------------------------------------------

  /** All node ids in the subtree rooted at id, including id (BFS). */
  subtreeIds(id: string): string[] {
    const out: string[] = [];
    const queue = [id];
    const seen = new Set<string>();
    // Read by index: shift() moves the whole queue, quadratic on a big branch.
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head];
      if (seen.has(cur)) continue;
      seen.add(cur);
      out.push(cur);
      const n = this.node(cur);
      if (n) queue.push(...n.childrenIds);
    }
    return out;
  }

  /** Nodes that are actually visible (not hidden by a collapsed ancestor). */
  visibleIds(rootId: string): string[] {
    // Iterative and cycle-safe: a corrupt tree must not hang (or overflow the
    // stack of) the status bar, which calls this on every repaint.
    const out: string[] = [];
    const seen = new Set<string>();
    const stack = [rootId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      const n = this.node(id);
      if (!n || n.collapsed) continue;
      for (let i = n.childrenIds.length - 1; i >= 0; i--) stack.push(n.childrenIds[i]);
    }
    return out;
  }

  depth(id: string): number {
    let d = 0;
    let cur = this.node(id)?.parentId ?? null;
    while (cur && d < 10_000) {
      d++;
      cur = this.node(cur)?.parentId ?? null;
    }
    return d;
  }

  /** 1-based index of `id` among its parent's children (-1 if root/absent). */
  siblingIndex(id: string): number {
    const n = this.node(id);
    if (!n?.parentId) return -1;
    const parent = this.node(n.parentId);
    if (!parent) return -1;
    return parent.childrenIds.indexOf(id);
  }

  /** Id of the first "main branch" ancestor (the child of the root), for coloring. */
  branchRootId(id: string): string {
    const rootId = this.sheet.rootNodeId;
    let cur: string | null = id;
    let prev: string | null = null;
    while (cur && cur !== rootId) {
      prev = cur;
      cur = this.node(cur)?.parentId ?? null;
    }
    return prev ?? id;
  }

  get visibleNodeCount(): number {
    return this.visibleIds(this.sheet.rootNodeId).length;
  }

  // -- factories ----------------------------------------------------------

  static blank(title = "Untitled map"): RnodeDocument {
    const central: MindNode = DocumentModel.makeNode("central", null, "Central topic", {
      fontSize: 22,
      fontWeight: 700,
    });
    const sheetId = uid("s");
    const sheet: Sheet = {
      sheetId,
      title: "Map 1",
      structure: { ...DEFAULT_STRUCTURE },
      rootNodeId: central.id,
      nodes: { [central.id]: central },
      relationships: [],
      boundaries: [],
      summaries: [],
      callouts: [],
      labels: [],
      zones: [],
      attachments: [],
      comments: [],
      presentation: {},
    };
    return {
      schemaVersion: SCHEMA_VERSION,
      documentId: uid("d"),
      title,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      archived: false,
      pinned: false,
      settings: { theme: "matte", showOutliner: false, showInspector: true, fontDefaults: FONT_DEFAULTS_VERSION },
      themeId: "r-node-matte",
      sheets: [sheet],
    };
  }

  /**
   * An empty draw.io-style diagram: light paper with a grid. Its root is the
   * PAGE — a freeform canvas one A4 page big (827 x 1169) that the renderer
   * draws as draw.io's paper and that grows as shapes go past its edges.
   * Every shape, text and arrow of the diagram is an item of it, so it has
   * everything a canvas has: the double-click picker, arrows from the shape
   * handles, corner resize, snapping, marquee. One empty rounded shape
   * starts it off, ready for Tab.
   */
  static blankDiagram(title = "Untitled diagram"): RnodeDocument {
    const doc = DocumentModel.blank(title);
    const sheet = doc.sheets[0];
    sheet.title = "Page 1";
    sheet.structure = { ...sheet.structure, structureType: "diagram", orientation: "horizontal" };
    const root = sheet.nodes[sheet.rootNodeId];
    root.title = "";
    root.titleRuns = [{ text: "" }];
    root.style = { freeform: true, width: 827, height: 1169, shape: "rect", fill: "transparent", stroke: "transparent", fontSize: TOPIC_FONT_SIZE, fontWeight: TOPIC_FONT_WEIGHT };
    root.position = { x: 0, y: 0, manual: true };
    const first = DocumentModel.makeNode("subtopic", root.id, "", {
      shape: "rounded", width: 120, height: 60, borderWidth: 1.5, align: "center",
      fontSize: TOPIC_FONT_SIZE, fontWeight: TOPIC_FONT_WEIGHT,
      freeformPosition: { x: 120, y: 120 },
    });
    first.titleRuns = [{ text: "" }];
    first.position = { x: 120, y: 120, manual: false };
    sheet.nodes[first.id] = first;
    root.childrenIds = [first.id];
    doc.settings = { ...doc.settings, theme: "light", grid: "lines" };
    return doc;
  }

  /** Demo document so the first launch is not a blank canvas. */
  static sample(): RnodeDocument {
    const doc = DocumentModel.blank("R-node — Roadmap");
    doc.settings.theme = "light";
    const sheet = doc.sheets[0];
    const root = sheet.nodes[sheet.rootNodeId];
    root.title = "R-node";

    const add = (parentId: string, title: string, type: NodeType = "main", task?: TaskInfo, style?: Style): MindNode => {
      const n = DocumentModel.makeNode(type, parentId, title, style);
      n.task = task ?? null;
      sheet.nodes[n.id] = n;
      sheet.nodes[parentId].childrenIds.push(n.id);
      return n;
    };

    const core = add(root.id, "Core editor", "main", undefined, { fill: "#ff646b" });
    add(core.id, "Document model + ops", "subtopic");
    add(core.id, "Undo / redo", "subtopic");
    add(core.id, "Canvas renderer", "subtopic", { status: "in-progress", priority: "high", progress: 60 });

    const structures = add(root.id, "Structures", "main", undefined, { fill: "#ff9a66" });
    add(structures.id, "Mind map", "subtopic", { status: "completed", priority: "high", progress: 100 });
    add(structures.id, "Logic chart", "subtopic");
    add(structures.id, "Tree / org chart", "subtopic");
    add(structures.id, "Timeline", "subtopic");

    const productivity = add(root.id, "Productivity", "main", undefined, { fill: "#4eb5e8" });
    add(productivity.id, "Outliner", "subtopic");
    add(productivity.id, "Tasks + Gantt", "subtopic");
    add(productivity.id, "Search", "subtopic");

    const collaboration = add(root.id, "Collaboration", "main", undefined, { fill: "#55c9bd" });
    add(collaboration.id, "CRDT sync", "subtopic");
    add(collaboration.id, "Presence", "subtopic");
    add(collaboration.id, "Permissions", "subtopic");

    const exportLayer = add(root.id, "Export", "main", undefined, { fill: "#a7d9bb" });
    add(exportLayer.id, "PNG / SVG / PDF", "subtopic");
    add(exportLayer.id, "Markdown / OPML", "subtopic");

    const ai = add(root.id, "AI (later)", "main", undefined, { fill: "#d979e5" });
    add(ai.id, "Map from prompt", "subtopic");
    add(ai.id, "Summarize branch", "subtopic");

    return doc;
  }

  static makeNode(type: NodeType, parentId: string | null, title: string, style?: Style): MindNode {
    const t = nowIso();
    const typeStyle: Style = type === "central"
      ? { fontSize: 22, fontWeight: 700, padding: 4, shape: "none" }
      : type === "main"
        ? { fontSize: TOPIC_FONT_SIZE, fontWeight: TOPIC_FONT_WEIGHT, padding: 9, cornerRadius: 8, shape: "rounded" }
        : type === "subtopic"
          ? { fontSize: TOPIC_FONT_SIZE, fontWeight: TOPIC_FONT_WEIGHT, padding: 7, cornerRadius: 8, shape: "rounded", align: "left" }
          : { fontSize: 14, fontWeight: 400, padding: 9, cornerRadius: 8, shape: "rounded" };
    return {
      id: uid("n"),
      type,
      parentId,
      childrenIds: [],
      title,
      position: { x: 0, y: 0, manual: false },
      style: { ...typeStyle, ...(style ?? {}) },
      collapsed: false,
      labels: [],
      markers: [],
      notes: "",
      task: null,
      metadata: { createdAt: t, updatedAt: t },
    };
  }
}
