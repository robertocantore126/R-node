/**
 * Regressions from the December 2026 audit: closing the last map, renaming a
 * map while it opens, a first desktop save that fails, case-only renames and
 * the size of the image worker pool.
 */
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeOp, type Op } from "../src/core/ops";
import type { RnodeDocument } from "../src/core/types";
import { EditorStore } from "../src/editor/store";
import { getAssetStore, TauriAssetStore } from "../src/persist/assets";
import { MemoryLibrary, type DocumentLibrary } from "../src/persist/library";
import { TauriStorageAdapter, type StorageAdapter } from "../src/persist/storage";

type Adapter = StorageAdapter & { library?: DocumentLibrary };
const memoryAdapter = (library?: DocumentLibrary): Adapter => ({ label: "test", library, async load() { return []; }, async save() {} });

const g = globalThis as unknown as { window?: Record<string, unknown> };
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  if (g.window) delete g.window.__TAURI__;
  vi.unstubAllGlobals();
});

/** A library whose reads wait, one by one, until released. */
class SlowLibrary extends MemoryLibrary {
  hold = false;
  waiting: (() => void)[] = [];
  override async get(id: string): Promise<RnodeDocument | null> {
    const doc = await super.get(id); // the copy as it is NOW
    if (this.hold) await new Promise<void>((r) => this.waiting.push(r));
    return doc;
  }
  async releaseAll(order: "first" | "last" = "first"): Promise<void> {
    this.hold = false;
    while (this.waiting.length) {
      (order === "first" ? this.waiting.shift() : this.waiting.pop())!();
      await tick();
    }
    await tick();
  }
}

/** Map `a` parked, another map open, reads held from here on. */
async function parkedMap(): Promise<{ store: EditorStore; lib: SlowLibrary; a: string }> {
  const lib = new SlowLibrary();
  const store = new EditorStore(memoryAdapter(lib));
  const a = store.getSnapshot().activeDocId;
  store.newDocument();
  await tick();
  lib.hold = true;
  return { store, lib, a };
}

describe("closing the last map", () => {
  it("forgets its undo history", async () => {
    const store = new EditorStore(memoryAdapter());
    const root = store.sheet.rootNodeId;
    store.execOps([makeOp<Op & { type: "setTitle" }>("setTitle", { id: root, title: "Edited", prev: store.sheet.nodes[root].title })]);
    const closed = store.doc.doc.documentId;
    await store.deleteDocument(closed);

    const before = JSON.stringify(store.sheet);
    expect(() => store.undo()).not.toThrow();
    expect(JSON.stringify(store.sheet)).toBe(before);
    expect(store.getSnapshot().activeDocId).not.toBe(closed);
    expect(store.getSnapshot().library.map((e) => e.documentId)).toEqual([store.doc.doc.documentId]);
    expect(store.hasUnsavedChanges()).toBe(true);
  });
});

describe("renaming a stored map while it opens", () => {
  for (const first of ["rename", "open"] as const) {
    for (const order of ["first", "last"] as const) {
      it(`keeps the new name (${first} starts first, ${order} read returns first)`, async () => {
        const { store, lib, a } = await parkedMap();
        let opening: Promise<void>;
        if (first === "rename") {
          store.renameDocument(a, "Renamed");
          opening = store.switchToDoc(a);
        } else {
          opening = store.switchToDoc(a);
          store.renameDocument(a, "Renamed");
        }
        await tick();
        await lib.releaseAll(order);
        await opening;
        expect(store.doc.doc.documentId).toBe(a);
        expect(store.doc.doc.title).toBe("Renamed");
        expect(store.getSnapshot().library.find((e) => e.documentId === a)?.title).toBe("Renamed");
        expect((await lib.get(a))?.title).toBe("Renamed");
      });
    }
  }

  it("a rename and an archive at once both survive", async () => {
    const { store, lib, a } = await parkedMap();
    store.renameDocument(a, "Renamed");
    store.toggleArchive(a);
    await tick();
    await lib.releaseAll();
    const stored = await lib.get(a);
    expect(stored?.title).toBe("Renamed");
    expect(stored?.archived).toBe(true);
  });

  it("a map closed during the rename does not come back", async () => {
    const { store, lib, a } = await parkedMap();
    store.renameDocument(a, "Renamed");
    await tick();
    await store.deleteDocument(a);
    await lib.releaseAll();
    expect(await lib.get(a)).toBeNull();
    expect(store.getSnapshot().library.some((e) => e.documentId === a)).toBe(false);
  });
});

describe("desktop files", () => {
  /** A disk that fails `failing` until it is cleared. */
  function desktop(): { store: EditorStore; adapter: TauriStorageAdapter; calls: string[]; disk: { failing: string | null } } {
    g.window ??= globalThis as unknown as Record<string, unknown>;
    const files = new Set<string>();
    const calls: string[] = [];
    const disk: { failing: string | null } = { failing: null };
    g.window.__TAURI__ = {
      core: {
        invoke: async (cmd: string, args: Record<string, unknown>) => {
          calls.push(cmd);
          if (cmd === disk.failing) throw new Error("disk full");
          if (cmd === "pick_document_file") return "C:/maps/New.rnode";
          if (cmd === "default_document_path") return "C:/scratch.rnode";
          if (cmd === "copy_assets") return 0;
          if (cmd === "write_document") {
            if (!args.create && !files.has(args.path as string)) throw new Error("the document file is missing");
            files.add(args.path as string);
          }
          return null;
        },
      },
    };
    TauriStorageAdapter.forgetLastDocument();
    const adapter = new TauriStorageAdapter();
    adapter.setRoot(null);
    const store = new EditorStore(adapter);
    const assets = getAssetStore();
    if (!(assets instanceof TauriAssetStore)) throw new Error("expected the desktop asset store");
    assets.setRoot(null);
    return { store, adapter, calls, disk };
  }

  for (const failing of ["copy_assets", "write_document"]) {
    it(`a first save that fails at ${failing} ties the map to no file, and the next one asks again`, async () => {
      const { store, adapter, calls, disk } = desktop();
      store.sheet.nodes[store.sheet.rootNodeId].style.image = "f".repeat(64);
      const title = store.doc.doc.title;
      const setRoot = vi.spyOn(getAssetStore() as TauriAssetStore, "setRoot");
      disk.failing = failing;
      await store.saveNow();
      expect(store.getSnapshot().sync).toBe("dirty");
      expect(adapter.currentPath).toBeNull();
      expect(store.doc.doc.title).toBe(title);
      if (failing === "write_document") expect(setRoot).toHaveBeenLastCalledWith(null);
      // No file of its own: renaming the map must not touch the disk.
      calls.length = 0;
      store.renameDocument(store.doc.doc.documentId, "Another name");
      await tick();
      expect(calls).not.toContain("rename_document");

      disk.failing = null;
      await store.saveNow();
      expect(calls).toContain("pick_document_file");
      expect(store.getSnapshot().sync).toBe("saved");
      expect(adapter.currentPath).toBe("C:/maps/New.rnode");
      setRoot.mockRestore();
    });
  }

  it("a rename that only changes the case renames the file", async () => {
    const { store, adapter, calls } = desktop();
    await store.saveNow();
    calls.length = 0;
    store.renameDocument(store.doc.doc.documentId, "NEW");
    await tick();
    expect(calls).toContain("rename_document");
    expect(adapter.currentPath).toBe("C:/maps/NEW.rnode");
  });
});

describe("image worker pool", () => {
  it("starts one worker per waiting image, up to the limit", async () => {
    let started = 0;
    vi.stubGlobal("navigator", { hardwareConcurrency: 8 });
    vi.stubGlobal("Worker", class { constructor() { started++; } postMessage(): void {} terminate(): void {} });
    const { importImageFile } = await import("../src/editor/imageImport");
    const image = (): Blob => new Blob(["x"], { type: "image/png" });
    void importImageFile(image());
    await tick();
    expect(started).toBe(1);
    for (let i = 0; i < 6; i++) void importImageFile(image());
    await tick();
    expect(started).toBe(4);
  });
});
