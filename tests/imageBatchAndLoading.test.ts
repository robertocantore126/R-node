// @vitest-environment jsdom
/** Many pictures at once, and what loading them costs. */
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorStore } from "../src/editor/store";
import { Renderer } from "../src/render/renderer";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const files = (n: number): File[] => Array.from({ length: n }, (_, i) => new File([`p${i}`], `p${i}.png`, { type: "image/png" }));
const card = (i: number, w = 300, h = 200): Any => ({ id: `pic${i}`, mime: "image/png", w, h, bytes: 1, name: `p${i}.png` });

function diagram(): { s: Any; page: string } {
  const s: Any = new EditorStore({ label: "t", async load() { return []; }, async save() { /* no-op */ } } as Any);
  s.newDocument("diagram");
  return { s, page: s.sheet.rootNodeId };
}

describe("many pictures at once", () => {
  it("makes a grid without overlaps, in one undo step, all selected", async () => {
    const { s, page } = diagram();
    const before = s.sheet.nodes[page].childrenIds.length;
    vi.spyOn(s, "importFilesBatch").mockResolvedValue({ cards: Array.from({ length: 7 }, (_, i) => card(i, 300, i % 2 ? 200 : 900)), failed: 0, cancelled: false });
    await s.addFreeformImageFiles(page, files(7), 200, 200);
    const kids = s.sheet.nodes[page].childrenIds.slice(before);
    expect(kids).toHaveLength(7);
    expect([...s.state.selection].sort()).toEqual([...kids].sort());
    const boxes = kids.map((id: string) => { const n = s.sheet.nodes[id]; return { ...n.style.freeformPosition, w: 180, h: n.style.image && Number(n.style.image.slice(3)) % 2 ? 120 : 540 }; });
    for (let i = 0; i < 7; i++) for (let j = i + 1; j < 7; j++) {
      const a = boxes[i], b = boxes[j];
      expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
    }
    s.undo();
    expect(s.sheet.nodes[page].childrenIds).toHaveLength(before);
  });

  it("says how many were refused and why, and adds nothing to another document", async () => {
    const { s, page } = diagram();
    const batch = vi.spyOn(s, "importFilesBatch").mockResolvedValue({ cards: [card(1)], failed: 2, reason: "too large", cancelled: false });
    const toast = vi.spyOn(s, "toast");
    await s.addFreeformImageFiles(page, files(3), 200, 200);
    expect(toast.mock.calls.at(-1)![0]).toBe("1 picture added, 2 refused — too large");
    batch.mockImplementation(async () => { s.newDocument("diagram"); return { cards: [card(2)], failed: 0, cancelled: false }; });
    await s.addFreeformImageFiles(page, files(3), 200, 200);
    expect(Object.values(s.sheet.nodes).some((n: Any) => n.style.image)).toBe(false);
  });

  it("paste takes every picture on a diagram", async () => {
    const { s, page } = diagram();
    const batch = vi.spyOn(s, "importFilesBatch").mockResolvedValue({ cards: [card(1), card(2)], failed: 0, cancelled: false });
    s.clearSelection();
    await s.pasteImageFiles(files(2));
    expect(batch).toHaveBeenCalledTimes(1);
    expect(s.sheet.nodes[page].childrenIds.filter((id: string) => s.sheet.nodes[id].style.image)).toHaveLength(2);
  });
});

describe("loading", () => {
  const canvas = (): Any => ({ width: 10, height: 10, style: {}, getContext: () => new Proxy({}, { get: () => () => undefined, set: () => true }) });

  it("never decodes a picture wider than it is", () => {
    const r: Any = new Renderer(canvas(), { assetStore: {} as Any });
    r.resolveImage = () => ({ w: 200, h: 2000 });
    expect(r.imageDecodeSize("a", 700)).toEqual({ bucket: 200, level: "original" });
    expect(r.imageDecodeSize("a", 100)).toEqual({ bucket: 128, level: "original" });
    r.resolveImage = () => ({ w: 4000, h: 3000 });
    expect(r.imageDecodeSize("a", 700).bucket).toBe(1024);
  });

  it("a slow big picture does not hold back the small ones", async () => {
    vi.stubGlobal("createImageBitmap", async (b: Any) => {
      if (b.slow) await new Promise(() => undefined);
      return { width: 8, height: 8, close() { /* no-op */ } };
    });
    const store: Any = { getMany: async (ids: string[]) => new Map(ids.map((id) => [id, { slow: id === "big" }])) };
    const r: Any = new Renderer(canvas(), { assetStore: store });
    r.recordImageAvgColor = () => null;
    r.visibleImageNodes = new Set(["n"]);
    const add = (imageId: string, bucket: number, priority: number): void => { r.decodeQueue.set(`${imageId}@${bucket}`, { key: `${imageId}@${bucket}`, imageId, nodeId: "n", level: "large", bucket, priority }); };
    add("big", 1024, 999);
    for (let i = 0; i < 30; i++) add(`s${i}`, 64, i);
    r.flushDecodeQueue();
    await new Promise((q) => setTimeout(q, 50));
    expect(r.imageCache.size).toBe(30);
    expect(r.inflightSmall).toBe(0);
    expect(r.inflightLarge).toBe(1);
  });

  it("pictures arriving together share a repaint, and the last one is always drawn", () => {
    vi.useFakeTimers();
    const repaint = vi.fn();
    const r: Any = new Renderer(canvas(), { assetStore: {} as Any, onRepaint: repaint });
    for (let i = 0; i < 20; i++) r.repaintForImage();
    expect(repaint).toHaveBeenCalledTimes(1);
    r.sceneCacheKey = "old";
    vi.advanceTimersByTime(100);
    expect(repaint).toHaveBeenCalledTimes(2);
    expect(r.sceneCacheKey).toBeNull();
    r.repaintForImage();
    r.dispose();
    vi.advanceTimersByTime(500);
    expect(repaint).toHaveBeenCalledTimes(2);
  });
});
