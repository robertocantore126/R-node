/** Pictures on a topic's border: geometry, the room they take, the drag, undo and exports. */
import { describe, expect, it, vi } from "vitest";
import { sideImages } from "../src/core/sideImages";
import { nodeImageIds } from "../src/core/ops";
import type { ImageSlot, MindNode, SideImage } from "../src/core/types";
import { EditorStore } from "../src/editor/store";
import { handleShortcut } from "../src/editor/shortcuts";
import { sheetToSvg } from "../src/export/svg";
import { HEURISTIC_MEASURER } from "../src/layout/measure";
import { canHaveSideImages, connectorCovers, nearestBorderSpot, sideDropRect, sideImageRects, sideOutsets, withSideImages } from "../src/layout/sideImages";

const settle = (s: EditorStore): void => (s as unknown as { settleLayoutNow(): void }).settleLayoutNow();
const box = { x: 0, y: 0, w: 200, h: 100 };
const resolve = (id: string): { w: number; h: number } | null => (id === "none" ? null : { w: 200, h: 100 });
const pic = (side: ImageSlot, at: number, w = 40, id = "pic"): SideImage => ({ id, side, at, w });
const topic = (...list: SideImage[]): MindNode => ({ id: "n", title: "", parentId: null, childrenIds: [], style: { sideImages: list } }) as unknown as MindNode;

function map(): { store: EditorStore; root: string; a: string; b: string } {
  const store = new EditorStore({ label: "test", load: async () => [], save: async () => {} });
  const root = store.sheet.rootNodeId;
  for (let i = 0; i < 2; i++) { store.select(root); store.createChild(); store.cancelEdit(); }
  const [a, b] = store.doc.node(root)!.childrenIds;
  store.sheet.attachments.push({ id: "pic", name: "made-up.png", mime: "image/png", w: 200, h: 100 } as never);
  return { store, root, a, b };
}
const listOf = (store: EditorStore, id: string): SideImage[] => sideImages(store.doc.node(id)!.style);
const hang = (store: EditorStore, id: string, ...list: SideImage[]): void => store.setNodeStyle(id, { sideImages: list });

describe("side picture geometry", () => {
  it("touches the border from outside on every side", () => {
    const at = (side: ImageSlot) => sideImageRects(box, topic(pic(side, 0.5)), resolve)[0];
    expect(at("left")).toMatchObject({ x: -40, y: 40, w: 40, h: 20 });
    expect(at("right")).toMatchObject({ x: 200, y: 40 });
    expect(at("top")).toMatchObject({ x: 80, y: -20 });
    expect(at("bottom")).toMatchObject({ x: 80, y: 100 });
  });

  it("stays on its side at both ends", () => {
    expect(sideImageRects(box, topic(pic("top", 0)), resolve)[0].x).toBe(0);
    expect(sideImageRects(box, topic(pic("top", 1)), resolve)[0].x).toBe(160);
  });

  it("never overlaps another picture on the same side", () => {
    const r = sideImageRects(box, topic(pic("top", 0.5), pic("top", 0.5), pic("top", 0.55)), resolve).sort((p, q) => p.x - q.x);
    expect(r).toHaveLength(3);
    for (let i = 1; i < r.length; i++) expect(r[i].x).toBeGreaterThanOrEqual(r[i - 1].x + r[i - 1].w);
  });

  it("covers the connector only while it lies on the middle of its side", () => {
    expect(connectorCovers(box, topic(pic("left", 0.5)), resolve).left).toBe(40);
    expect(connectorCovers(box, topic(pic("left", 0)), resolve).left).toBe(0);
    expect(connectorCovers(box, topic(pic("left", 0.5)), resolve).right).toBe(0);
  });

  it("measures the same wherever the topic lies on the map", () => {
    const far = { x: 640, y: -310, w: 200, h: 100 };
    const n = topic(pic("left", 0.5), pic("top", 0.5));
    expect(connectorCovers(far, n, resolve)).toEqual(connectorCovers(box, n, resolve));
    expect(sideOutsets(far, n, resolve)).toEqual({ left: 40, top: 20, right: 0, bottom: 0 });
    expect(withSideImages(far, n, resolve)).toEqual({ x: 600, y: -330, w: 240, h: 120 });
  });

  it("finds the nearest border, outside and inside", () => {
    expect(nearestBorderSpot(box, -10, 25)).toMatchObject({ side: "left", at: 0.25, distance: 10 });
    expect(nearestBorderSpot(box, 100, 97)).toMatchObject({ side: "bottom", at: 0.5, distance: -3 });
  });

  it("previews a picture where it lands", () => {
    const { x, y, w, h } = sideImageRects(box, topic(pic("right", 0.3)), resolve)[0];
    expect(sideDropRect(box, "right", 0.3, 40, 20)).toEqual({ x, y, w, h });
  });

  it("skips malformed entries from a damaged file", () => {
    const style = { sideImages: [pic("top", 0.5), null, { id: "x" }, { ...pic("top", 0.5), side: "middle" }, { ...pic("top", 0.5), w: -1 }] };
    expect(sideImages(style as never)).toEqual([pic("top", 0.5)]);
    expect(sideImages({ sideImages: "no" } as never)).toEqual([]);
  });
});

describe("the topic makes room for the connector", () => {
  /** The side the connector enters `a` from. */
  const inner = (store: EditorStore, root: string, a: string): ImageSlot =>
    store.sheet.nodes[a].position.x > store.sheet.nodes[root].position.x ? "left" : "right";

  it("moves away only while the picture is on the connector", () => {
    const { store, root, a } = map();
    settle(store);
    const x = store.sheet.nodes[a].position.x;
    const side = inner(store, root, a);
    hang(store, a, pic(side, 0.5, 72));
    settle(store);
    const moved = Math.abs(store.sheet.nodes[a].position.x - x);
    expect(moved).toBeGreaterThan(30);
    store.undo();
    settle(store);
    expect(store.sheet.nodes[a].position.x).toBe(x);
  });

  it("never sends a branch to the other side of the map", () => {
    for (const structureType of ["mindmap", "logic"] as const) {
      const { store, root } = map();
      for (let i = 0; i < 2; i++) { store.createChildOf(root); store.cancelEdit(); }
      store.sheet.structure.structureType = structureType;
      settle(store);
      const kids = store.doc.node(root)!.childrenIds;
      const places = (): string => kids.map((id) => {
        const p = store.sheet.nodes[id].position, r = store.sheet.nodes[root].position;
        return `${p.x > r.x} ${p.y > r.y}`;
      }).join();
      const before = structureType === "logic" ? places() : places().replace(/ \w+/g, "");
      for (const id of kids) for (const w of [72, 400]) {
        hang(store, id, pic("top", 0.5, w));
        settle(store);
        expect(structureType === "logic" ? places() : places().replace(/ \w+/g, ""), `${structureType} ${id} ${w}`).toBe(before);
        store.undo();
      }
    }
  });

  it("asks for the soft glide when a drag changes the room", () => {
    const { store, root, a, b } = map();
    settle(store);
    hang(store, a, pic(inner(store, root, a), 0.5, 72));
    settle(store);
    const soft = vi.fn();
    store.onSoftMove = soft;
    store.beginSideImageDrag(a, 0);
    store.setSideImageDraft({ nodeId: b, side: "top", at: 0.5 });
    expect(soft).toHaveBeenCalled();
  });
});

describe("dragging a side picture", () => {
  it("slides along the border as one undo step", () => {
    const { store, a } = map();
    hang(store, a, pic("top", 0.2));
    store.beginSideImageDrag(a, 0);
    for (const at of [0.3, 0.5, 0.8]) store.setSideImageDraft({ nodeId: a, side: "top", at });
    store.commitSideImageDrag();
    expect(listOf(store, a)).toEqual([pic("top", 0.8)]);
    store.undo();
    expect(listOf(store, a)).toEqual([pic("top", 0.2)]);
  });

  it("moves to another topic, and back with one undo", () => {
    const { store, a, b } = map();
    hang(store, a, pic("top", 0.2));
    store.beginSideImageDrag(a, 0);
    store.setSideImageDraft({ nodeId: b, side: "bottom", at: 0.5 });
    store.commitSideImageDrag();
    expect(listOf(store, a)).toEqual([]);
    expect(listOf(store, b)).toEqual([pic("bottom", 0.5)]);
    store.undo();
    expect(listOf(store, a)).toHaveLength(1);
    expect(listOf(store, b)).toEqual([]);
  });

  it("returns when let go in the air, leaving nothing to undo", () => {
    const { store, a } = map();
    hang(store, a, pic("top", 0.2));
    const before = store.doc.node(a)!.style;
    store.beginSideImageDrag(a, 0);
    store.setSideImageDraft(null);
    expect(listOf(store, a)).toEqual([]);
    store.commitSideImageDrag();
    expect(store.doc.node(a)!.style).toEqual(before);
    store.undo();
    expect(listOf(store, a)).toEqual([]);
  });

  it("does not glide or change anything on a plain click", () => {
    const { store, a } = map();
    hang(store, a, pic("top", 0.2));
    const soft = vi.fn();
    store.onSoftMove = soft;
    const rev = store.revision;
    store.beginSideImageDrag(a, 0);
    store.cancelSideImageDrag();
    expect(soft).not.toHaveBeenCalled();
    expect(store.revision).toBe(rev);
  });

  it("resizes as one undo step", () => {
    const { store, a } = map();
    hang(store, a, pic("top", 0.2));
    store.beginImageResize(a);
    store.setSideImageWidthDraft(a, 0, 60);
    store.setSideImageWidthDraft(a, 0, 90);
    store.commitImageResize();
    expect(listOf(store, a)[0].w).toBe(90);
    store.undo();
    expect(listOf(store, a)[0].w).toBe(40);
  });
});

describe("side pictures elsewhere in the app", () => {
  it("carries a picture from inside a topic onto a border", () => {
    const { store, a, b } = map();
    store.setNodeStyle(a, { image: "pic" });
    store.moveToSide({ nodeId: a, slot: "top" }, b, "right", 0.5);
    expect(store.doc.node(a)!.style.image).toBeUndefined();
    expect(listOf(store, b)).toMatchObject([{ id: "pic", side: "right", at: 0.5, w: 72 }]);
    store.undo();
    expect(store.doc.node(a)!.style.image).toBe("pic");
    expect(listOf(store, b)).toEqual([]);
  });

  it("Delete removes the selected picture, not its topic", () => {
    const { store, a } = map();
    hang(store, a, pic("top", 0.2), pic("left", 0.2));
    store.selectSideImage(a, 0);
    handleShortcut(store, { key: "Delete", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, preventDefault() {}, target: null } as never, 1000, 700);
    expect(store.doc.node(a)).toBeDefined();
    expect(listOf(store, a)).toEqual([pic("left", 0.2)]);
  });

  it("counts as used, so saving keeps the picture's file", () => {
    expect([...nodeImageIds(topic(pic("top", 0.5, 40, "kept")))]).toContain("kept");
  });

  it("is for map topics only", () => {
    const { store, a } = map();
    expect(canHaveSideImages(store.sheet, a)).toBe(true);
    store.createFreeformTopic();
    store.cancelEdit();
    const canvas = Object.values(store.sheet.nodes).find((n) => n.style.freeform)!.id;
    expect(canHaveSideImages(store.sheet, canvas)).toBe(false);
  });

  it("widens the exported page", async () => {
    const { store, a } = map();
    const size = async (): Promise<number> => {
      settle(store);
      const out = await sheetToSvg(store.sheet, {
        measurer: HEURISTIC_MEASURER, colorOf: () => ({ fill: "#ffffff", text: "#000000" }), linkColorOf: () => "#888888", background: null,
      });
      return Number(/height="([\d.]+)"/.exec(out.svg)![1]);
    };
    const before = await size();
    hang(store, a, pic("top", 0.5, 400));
    expect(await size()).toBeGreaterThan(before);
  });
});
