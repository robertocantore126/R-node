// @vitest-environment jsdom
/** The bugs found by the December 2026 review, each through the real store or renderer. */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseDrawio, pictureBlob, stylePicture } from "../src/core/drawio";
import { EditorStore } from "../src/editor/store";
import * as assets from "../src/persist/assets";
import { Renderer, toItemVector } from "../src/render/renderer";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const memory: Any = { label: "test", async load() { return []; }, async save() { /* no-op */ } };

function diagram(): { s: Any; page: string; first: string } {
  const s: Any = new EditorStore(memory);
  s.newDocument("diagram");
  const page = s.sheet.rootNodeId;
  return { s, page, first: s.sheet.nodes[page].childrenIds[0] };
}
/** The first shape with Tab children A, B, C. */
function abc(): { s: Any; page: string; first: string; ids: string[] } {
  const d = diagram();
  const ids = ["A", "B", "C"].map((t) => {
    const id = d.s.diagramTab(d.first);
    d.s.sheet.nodes[id].title = t;
    return id;
  });
  return { ...d, ids };
}
/** Titles of the Tab children, in arrow order and in the order seen on the page. */
function column(s: Any, parent: string): { arrows: string[]; seen: string[] } {
  const kids = s.sheet.relationships.filter((r: Any) => r.tree && r.fromId === parent).map((r: Any) => s.sheet.nodes[r.toId]);
  return {
    arrows: kids.map((n: Any) => n.title),
    seen: [...kids].sort((a, b) => a.style.freeformPosition.y - b.style.freeformPosition.y).map((n: Any) => n.title),
  };
}

describe("nothing is lost", () => {
  it("an arrow attached to a group is still there after reopening the map", () => {
    const { s, page, ids } = abc();
    const x = s.createFreeformItem(page, 100, 700, "X");
    s.selectMany([ids[0], ids[1]]);
    s.createGroupFromSelection();
    const group = s.sheet.boundaries[0].id;
    s.createRelationship(x, group, { lineStyle: "solid" });
    s.sheet.relationships.push({ id: "dangling", fromId: x, toId: "nobody" });
    const back = s.validateImportedDoc(JSON.parse(JSON.stringify(s.doc.doc))).sheets[0];
    expect(back.relationships.some((r: Any) => r.toId === group)).toBe(true);
    expect(back.relationships.some((r: Any) => r.id === "dangling")).toBe(false);
  });

  it("undo of a delete puts Tab children back in their place, and redo works", () => {
    const { s, first, ids } = abc();
    const before = JSON.stringify(s.sheet.relationships);
    for (const pick of [[ids[0]], [ids[1]], [ids[0], ids[2]], ids]) {
      s.selectMany(pick);
      s.deleteSelection();
      const gone = JSON.stringify(s.sheet.relationships);
      s.undo();
      expect(JSON.stringify(s.sheet.relationships)).toBe(before);
      s.redo();
      expect(JSON.stringify(s.sheet.relationships)).toBe(gone);
      s.undo();
    }
    s.diagramTab(first);
    expect(column(s, first).seen).toEqual(["A", "B", "C", ""]);
  });

  it("undo of deleting one arrow keeps the order too", () => {
    const { s, first, ids } = abc();
    s.selectRelationship(s.sheet.relationships.find((r: Any) => r.toId === ids[0]).id);
    s.deleteSelectedRelationship();
    s.undo();
    s.diagramTab(first);
    expect(column(s, first).seen).toEqual(["A", "B", "C", ""]);
  });

  it("duplicate keeps notes, labels, markers and the collapsed state", () => {
    const { s, page, ids } = abc();
    Object.assign(s.sheet.nodes[ids[0]], { notes: "my note", labels: ["l"], markers: ["m"], collapsed: true });
    const had = new Set(s.sheet.nodes[page].childrenIds);
    s.select(ids[0]);
    s.duplicateTopic();
    const copy = s.sheet.nodes[s.sheet.nodes[page].childrenIds.find((i: string) => !had.has(i))];
    expect(copy).toMatchObject({ title: "A", notes: "my note", labels: ["l"], markers: ["m"], collapsed: true });
    s.undo();
    s.redo();
    expect(s.sheet.nodes[copy.id].notes).toBe("my note");
  });

  it("duplicate brings the Tab children and their arrows, in order", () => {
    const { s, page, first } = abc();
    const had = new Set(s.sheet.nodes[page].childrenIds);
    s.select(first);
    s.duplicateTopic();
    const added = s.sheet.nodes[page].childrenIds.filter((i: string) => !had.has(i));
    expect(added).toHaveLength(4);
    expect(column(s, added[0])).toEqual({ arrows: ["A", "B", "C"], seen: ["A", "B", "C"] });
    s.undo();
    expect(s.sheet.nodes[page].childrenIds).toHaveLength(had.size);
  });

  it("copy and paste keeps notes, and bends move with the shapes", async () => {
    const { s, page } = diagram();
    const a = s.createFreeformItem(page, 100, 500, "P"), b = s.createFreeformItem(page, 400, 500, "Q");
    s.sheet.nodes[a].notes = "keep me";
    s.createRelationship(a, b, { waypoints: [{ x: 250, y: 600 }], connector: "straight" });
    s.selectMany([a, b]);
    await s.copySelection();
    s.clearSelection();
    await s.paste(page, s.copiedElements.payload);
    const rel = s.sheet.relationships.at(-1);
    const from = s.sheet.nodes[rel.fromId];
    const d = { x: from.style.freeformPosition.x - s.sheet.nodes[a].style.freeformPosition.x, y: from.style.freeformPosition.y - s.sheet.nodes[a].style.freeformPosition.y };
    expect(from.notes).toBe("keep me");
    expect(d.x).toBeGreaterThan(0);
    expect(rel.waypoints).toEqual([{ x: 250 + d.x, y: 600 + d.y }]);
  });

  it("bends stay with the shapes when pasted into a container, or copied inside one", async () => {
    const { s, page } = diagram();
    const a = s.createFreeformItem(page, 100, 500, "P"), b = s.createFreeformItem(page, 200, 500, "Q");
    s.createRelationship(a, b, { waypoints: [{ x: 150, y: 560 }], connector: "straight" });
    const box = s.createFreeformContainer(page, 500, 800);
    s.selectMany([a, b]);
    await s.copySelection();
    await s.paste(box, s.copiedElements.payload);
    const rel = s.sheet.relationships.at(-1);
    const at = (id: string): { x: number; y: number } => s.sheet.nodes[id].style.freeformPosition;
    expect(s.sheet.nodes[rel.fromId].parentId).toBe(box);
    expect({ x: rel.waypoints[0].x - at(rel.fromId).x, y: rel.waypoints[0].y - at(rel.fromId).y }).toEqual({ x: 150 - at(a).x, y: 560 - at(a).y });
    // The container copied whole: its bends are its own.
    s.select(box);
    await s.copySelection();
    await s.paste(page, s.copiedElements.payload);
    expect(s.sheet.relationships.at(-1).waypoints).toEqual(rel.waypoints);
  });
});

describe("Tab and Enter on a diagram", () => {
  it("Enter on a Tab child adds the new one right after it, in one undo step", () => {
    const { s, first, ids } = abc();
    s.select(ids[0]);
    s.createSibling();
    expect(column(s, first)).toEqual({ arrows: ["A", "", "B", "C"], seen: ["A", "", "B", "C"] });
    s.commitEdit();
    s.undo();
    expect(column(s, first).seen).toEqual(["A", "B", "C"]);
  });

  it("Enter again on the same shape does not stack the new shapes", () => {
    const { s, page, first } = diagram();
    for (let i = 0; i < 3; i++) {
      s.select(first);
      s.createSibling();
      s.commitEdit();
    }
    const ys = s.sheet.nodes[page].childrenIds.map((i: string) => s.sheet.nodes[i].style.freeformPosition.y);
    expect(ys).toHaveLength(4);
    for (let i = 1; i < 4; i++) expect(ys[i] - ys[i - 1]).toBeGreaterThanOrEqual(60);
  });

  it("inside a container Tab makes a shape with an arrow, Enter a shape below", () => {
    const { s, page } = diagram();
    const box = s.createFreeformContainer(page, 400, 600), p = s.sheet.nodes[box].position;
    const id = s.createFreeformItem(box, p.x + 100, p.y + 90, "In", undefined, "rect");
    s.commitEdit();
    for (let i = 0; i < 2; i++) { s.select(id); s.createChild(); }
    s.select(id);
    s.createSibling();
    s.commitEdit();
    const kids = s.sheet.nodes[box].childrenIds.map((k: string) => s.sheet.nodes[k]);
    expect(s.sheet.nodes[id].childrenIds).toEqual([]);
    expect(kids).toHaveLength(4);
    expect(s.sheet.relationships.filter((r: Any) => r.fromId === id)).toHaveLength(2);
    for (const k of kids) expect(k.style.shape).toBe("rect");
    const spots = kids.map((k: Any) => k.style.freeformPosition);
    for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) {
      expect(Math.abs(spots[i].x - spots[j].x) >= 120 || Math.abs(spots[i].y - spots[j].y) >= 60).toBe(true);
    }
  });
});

describe("painting and hit testing", () => {
  let texts: string[];
  let fills: string[];
  let images: number;
  let ctx: Any;
  const canvas = (): Any => ({ width: 800, height: 600, style: {}, getContext: () => ctx });
  beforeEach(() => {
    texts = [];
    fills = [];
    images = 0;
    const own: Any = {
      measureText: (t: string) => ({ width: t.length * 8 }),
      fillText: (t: string) => { texts.push(t); },
      drawImage: () => { images++; },
      fillRect: () => { fills.push(own.fillStyle); },
      createLinearGradient: () => ({ addColorStop() { /* no-op */ } }),
      getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    };
    ctx = new Proxy(own, { get: (t, k) => (k in t ? t[k] : () => undefined), set: (t, k, v) => { t[k] = v; return true; } });
    const real = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => (tag === "canvas" ? canvas() : real(tag))) as Any);
    vi.stubGlobal("createImageBitmap", async () => ({ width: 64, height: 64, close() { /* no-op */ } }));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
  const state = (s: Any, over: Any = {}): Any => ({ sheet: s.sheet, camera: { x: 400, y: 600, scale: 1 }, selection: new Set(), editingId: null, hoverId: null, drop: null, viewW: 2000, viewH: 2000, themeName: "light", ...over });

  it("a rotated shape is hit where it is seen, cached or not", () => {
    const { s, page } = diagram();
    const id = s.createFreeformItem(page, 400, 600, "R", undefined, "rect");
    s.commitEdit();
    const n = s.sheet.nodes[id];
    n.style = { ...n.style, width: 1400, height: 40, rotation: 90 };
    s.settleLayoutNow();
    const r: Any = new Renderer(canvas(), { assetStore: {} as Any });
    for (const st of [state(s), state(s, { rev: 1 })]) {
      const b = r.nodeWorldRect(st, id), cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      expect(r.hitTest(st, cx, cy - 650)).toBe(id);
      expect(r.hitTest(st, cx - 300, cy)).not.toBe(id);
      // Only its turned end is in this view: it still counts as visible.
      const far = { ...st, rev: st.rev && 2, viewW: 100, viewH: 100, camera: { x: cx, y: cy - 640, scale: 1 } };
      expect(r.visiblePlacedList(far).some((p: Any) => p.node.id === id)).toBe(true);
    }
    const v = toItemVector(90, 0, 10);
    expect(v.x).toBeCloseTo(10);
    expect(v.y).toBeCloseTo(0);
  });

  it("the PNG has its pictures, its background and the arrows of groups", async () => {
    const { s, page, ids } = abc();
    s.sheet.attachments.push({ id: "pic", mime: "image/png", w: 64, h: 64, bytes: 1, name: "p.png" });
    s.createFreeformItem(page, 300, 900, "", "pic");
    s.selectMany([ids[0], ids[1]]);
    s.createGroupFromSelection();
    s.createRelationship(s.createFreeformItem(page, 100, 700, "X"), s.sheet.boundaries[0].id, { label: "first\nsecond", lineStyle: "solid" });
    const store: Any = { get: async () => new Blob(["x"]) };
    const r: Any = new Renderer(canvas(), { assetStore: store });
    await r.exportPng(state(s, { background: "#123456" }));
    expect(images).toBeGreaterThan(0);
    expect(fills[0]).toBe("#123456");
    expect(texts).toEqual(expect.arrayContaining(["first", "second"]));
  });

  it("a picture that could not be read is asked for again, a few times", async () => {
    vi.useFakeTimers();
    const repaint = vi.fn();
    const r: Any = new Renderer(canvas(), { assetStore: {} as Any, onRepaint: repaint });
    for (let i = 0; i < 5; i++) {
      r.markFailed("pic@256");
      expect(r.failedRecently("pic@256")).toBe(true);
      vi.advanceTimersByTime(10_100);
      expect(r.failedRecently("pic@256")).toBe(false);
    }
    expect(repaint).toHaveBeenCalledTimes(3);
    r.dispose();
  });
});

describe("saving and storing", () => {
  afterEach(() => vi.restoreAllMocks());
  const denied = (name: string): Any => ({ createWritable: async () => { throw Object.assign(new Error("no"), { name }); } });

  it("asks to write to the file again before building it", async () => {
    const { s } = diagram();
    const ask = vi.fn(async () => "granted");
    const handle: Any = { queryPermission: async () => "prompt", requestPermission: ask };
    s.fileHandles.set(`${s.doc.doc.documentId}`, handle);
    expect(await s.mayWrite(handle)).toBe(true);
    expect(ask).toHaveBeenCalledWith({ mode: "readwrite" });
    expect(await s.mayWrite({ ...handle, requestPermission: async () => "denied" })).toBe(false);
  });

  it("says so when the file was not written, and forgets only a stale file", async () => {
    const { s } = diagram();
    const down = vi.spyOn(s, "download").mockImplementation(() => undefined);
    const forget = vi.spyOn(s, "clearFileHandle");
    s.saveFallback = null;
    await s.writePortableBytes(new Blob(["x"]), "a.rnode", {}, "rnode", denied("QuotaExceededError"));
    expect(s.saveFallback).toBe("no");
    expect(down).toHaveBeenCalledTimes(1);
    expect(forget).not.toHaveBeenCalled();
    await s.writePortableBytes(new Blob(["x"]), "a.rnode", {}, "rnode", denied("NotFoundError"));
    expect(forget).toHaveBeenCalledTimes(1);
  });

  it("the save message does not say Saved when only a copy was made", async () => {
    const { s } = diagram();
    vi.spyOn(s, "writePortableRnode").mockImplementation(async () => { s.saveFallback = "disk full"; return true; });
    const toast = vi.spyOn(s, "toast");
    await s.saveNow();
    expect(toast.mock.calls.at(-1)![0]).toMatch(/NOT updated \(disk full\)/);
  });

  it("full storage is a message, not a silent failure", async () => {
    const { s, page } = diagram();
    const full = async (): Promise<never> => { throw new DOMException("q", "QuotaExceededError"); };
    vi.spyOn(assets, "getAssetStore").mockReturnValue({ putUnderId: full, putMany: full } as Any);
    const pic = await import("../src/editor/imageImport");
    let n = 0;
    vi.spyOn(pic, "importImageFile").mockImplementation(async () => ({ id: `i${n++}`, levels: {}, meta: { mime: "image/png", w: 1, h: 1, bytes: 1 } }) as Any);
    const toast = vi.spyOn(s, "toast");
    const file = (): File => new File(["x"], "a.png", { type: "image/png" });
    await s.addFreeformImageFile(page, file(), 100, 100);
    expect(toast.mock.calls.at(-1)![0]).toMatch(/storage is full/);
    const res = await s.importFilesBatch([file(), file()]);
    expect(res).toMatchObject({ cards: [], failed: 2, reason: "the browser's storage is full" });
  });
});

describe("draw.io pictures", () => {
  const PNG = "iVBORw0KGgo=";
  const xml = `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>
    <mxCell id="a" value="" style="shape=image;aspect=fixed;image=data:image/png,${PNG};" vertex="1" parent="1"><mxGeometry x="10" y="20" width="200" height="100" as="geometry"/></mxCell>
    <mxCell id="b" value="Web" style="shape=image;image=https://example.com/x.png;" vertex="1" parent="1"><mxGeometry x="300" y="20" width="50" height="50" as="geometry"/></mxCell>
  </root></mxGraphModel>`;

  it("reads the picture out of the style, base64 marker or not", async () => {
    expect(stylePicture(`shape=image;image=data:image/png;base64,${PNG};x=1`)).toBe(`data:image/png;base64,${PNG}`);
    expect(stylePicture("rounded=1;imageWidth=20")).toBeUndefined();
    for (const uri of [`data:image/png,${PNG}`, `data:image/png;base64,${PNG}`]) expect(pictureBlob(uri)).toMatchObject({ type: "image/png", size: 8 });
    expect(pictureBlob("data:image/svg+xml,%3Csvg%2F%3E")!.size).toBe(6);
    const d = (await parseDrawio(xml))!;
    expect(d.vertices[0]).toMatchObject({ shape: "none", picture: `data:image/png,${PNG}` });
    expect(d.vertices[1]).toMatchObject({ linkedPicture: true });
  });

  it("puts it on the page, fitted in its box; one undo removes it", async () => {
    const { s, page } = diagram();
    const before = s.sheet.nodes[page].childrenIds.length;
    vi.spyOn(s, "importToCard").mockResolvedValue({ ok: true, card: { id: "pic", mime: "image/png", w: 50, h: 50, bytes: 8, name: "x" } });
    const toast = vi.spyOn(s, "toast");
    expect(await s.drawioInto(xml, s.sheet.nodes[page])).toBe("done");
    const kids = s.sheet.nodes[page].childrenIds.map((k: string) => s.sheet.nodes[k]);
    expect(kids.at(-2).style).toMatchObject({ image: "pic", imageWidth: 100 });
    expect(s.sheet.attachments.map((a: Any) => a.id)).toEqual(["pic"]);
    expect(toast.mock.calls.at(-1)![0]).toMatch(/1 picture is missing/);
    s.undo();
    expect(s.sheet.nodes[page].childrenIds).toHaveLength(before);
    expect(s.sheet.attachments).toEqual([]);
  });
});

describe("writing a big file", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const target = (log: string[], fail?: string): any => ({ createWritable: async () => ({
    write: async () => { log.push("write"); if (fail) throw Object.assign(new Error("bad"), { name: fail }); },
    close: async () => { log.push("close"); }, abort: async () => { log.push("abort"); },
  }) });
  /** Three chunks; `bad`: the last one cannot be read. */
  const big = (bad = false): Any => ({ size: 3, async *chunks() {
    yield new Uint8Array(1); yield new Uint8Array(1);
    if (bad) throw Object.assign(new Error("gone"), { name: "NotFoundError" });
    yield new Uint8Array(1);
  }, toBlob: async () => new Blob(["x"]) });

  it("reports progress, and a cancel leaves the user's file alone", async () => {
    const { s } = diagram();
    const down = vi.spyOn(s, "download").mockImplementation(() => undefined);
    const log: string[] = [], seen: number[] = [];
    expect(await s.writePortableBytes(big(), "a.rnode", {}, "rnode", target(log), { onProgress: (f: number) => seen.push(f) })).toBe(true);
    expect(log).toEqual(["write", "write", "write", "close"]);
    expect(seen.at(-1)).toBe(1);
    log.length = 0;
    const ac = new AbortController();
    await expect(s.writePortableBytes(big(), "a.rnode", {}, "rnode", target(log), { signal: ac.signal, onProgress: (f: number) => { if (f > 0) ac.abort(); } })).rejects.toMatchObject({ name: "AbortError" });
    expect(log.at(-1)).toBe("abort");
    expect(log).not.toContain("close");
    expect(down).not.toHaveBeenCalled();
  });

  it("a picture that cannot be read fails the save instead of downloading a broken copy", async () => {
    const { s } = diagram();
    const down = vi.spyOn(s, "download").mockImplementation(() => undefined);
    const forget = vi.spyOn(s, "clearFileHandle");
    const log: string[] = [];
    await expect(s.writePortableBytes(big(true), "a.rnode", {}, "rnode", target(log))).rejects.toMatchObject({ message: "gone" });
    expect(log).toContain("abort");
    expect(log).not.toContain("close");
    expect(down).not.toHaveBeenCalled();
    expect(forget).not.toHaveBeenCalled();
  });

  it("a full disk still leaves a downloaded copy", async () => {
    const { s } = diagram();
    const down = vi.spyOn(s, "download").mockImplementation(() => undefined);
    const log: string[] = [];
    expect(await s.writePortableBytes(big(), "a.rnode", {}, "rnode", target(log, "QuotaExceededError"))).toBe(true);
    expect(log.at(-1)).toBe("abort");
    expect(down).toHaveBeenCalledTimes(1);
    expect(s.saveFallback).toBe("bad");
  });
});
