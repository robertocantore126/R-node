/**
 * The desktop file commands run off the main thread, so the window stays
 * usable while they work: what the user does during a "Save as…" or an image
 * collection must not reach the wrong file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorStore } from "../src/editor/store";
import { getAssetStore, TauriAssetStore, type AssetBlob, type AssetLevel, type AssetMeta } from "../src/persist/assets";
import { TauriStorageAdapter } from "../src/persist/storage";

const SCRATCH = "C:/scratch.rnode";
const FILE = "C:/maps/New.rnode";
const g = globalThis as unknown as { window?: Record<string, unknown> };
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Files as id sets; a command named in `held` waits for release(). */
let files: Map<string, Set<string>>;
let writes: { path: string; documentId: string }[];
let held: Set<string>;
let waiting: (() => void)[];

async function release(): Promise<void> {
  held.clear();
  while (waiting.length) {
    waiting.shift()!();
    await tick();
  }
}

function desktop(): { store: EditorStore; assets: TauriAssetStore } {
  g.window ??= globalThis as unknown as Record<string, unknown>;
  const file = (p: unknown): Set<string> => {
    const key = p as string;
    if (!files.has(key)) files.set(key, new Set());
    return files.get(key)!;
  };
  g.window.__TAURI__ = {
    core: {
      invoke: async (cmd: string, args: Record<string, unknown>, opts?: { headers: Record<string, string> }) => {
        if (held.has(cmd)) await new Promise<void>((r) => waiting.push(r));
        if (cmd === "default_document_path") return SCRATCH;
        if (cmd === "pick_document_file") return FILE;
        if (cmd === "put_asset") {
          const a = JSON.parse(decodeURIComponent(opts!.headers["x-rnode-args"])) as { path: string; id: string };
          file(a.path).add(a.id);
        }
        if (cmd === "copy_assets") {
          const ids = args.ids as string[];
          const there = ids.filter((id) => file(args.from).has(id));
          for (const id of there) file(args.to).add(id);
          return ids.length - there.length;
        }
        if (cmd === "delete_asset") file(args.path).delete(args.id as string);
        if (cmd === "list_assets") return [...file(args.path)];
        if (cmd === "write_document") {
          file(args.path);
          writes.push({ path: args.path as string, documentId: (JSON.parse(args.data as string) as { documentId: string }).documentId });
        }
        return null;
      },
    },
  };
  TauriStorageAdapter.forgetLastDocument();
  const adapter = new TauriStorageAdapter();
  adapter.setRoot(null);
  const store = new EditorStore(adapter);
  const assets = getAssetStore() as TauriAssetStore;
  assets.setRoot(null);
  return { store, assets };
}

function put(assets: TauriAssetStore, id: string): Promise<void> {
  const blob: AssetBlob = { blob: new Blob(["x"]), w: 1, h: 1 };
  const levels: Record<AssetLevel, AssetBlob> = { original: blob, large: blob, small: blob };
  return assets.putUnderId(id, levels, { id, mime: "image/png", w: 1, h: 1, bytes: 1 } as AssetMeta);
}

beforeEach(() => {
  files = new Map();
  writes = [];
  held = new Set();
  waiting = [];
});
afterEach(() => {
  if (g.window) delete g.window.__TAURI__;
  vi.unstubAllGlobals();
});

describe("during a Save as…", () => {
  it("a picture added while the others are copied reaches the new file", async () => {
    const { store, assets } = desktop();
    await put(assets, "first");
    store.sheet.nodes[store.sheet.rootNodeId].style.image = "first";
    held.add("copy_assets");
    const saving = store.saveNow();
    await tick();
    await put(assets, "pasted");
    await release();
    await saving;
    expect(store.getSnapshot().sync).toBe("saved");
    expect([...files.get(FILE)!].sort()).toEqual(["first", "pasted"]);
  });

  it("a picture still being written to the old file when the map moves follows it", async () => {
    const { store, assets } = desktop();
    await put(assets, "first");
    store.sheet.nodes[store.sheet.rootNodeId].style.image = "first";
    held.add("put_asset");
    const pasting = put(assets, "slow");
    await tick();
    await store.saveNow();
    expect(files.get(FILE)!.has("slow")).toBe(false);
    await release();
    await pasting;
    expect(files.get(FILE)!.has("slow")).toBe(true);
  });

  it("opening another map stops the save: that map is not written to the file", async () => {
    const { store, assets } = desktop();
    await put(assets, "first");
    store.sheet.nodes[store.sheet.rootNodeId].style.image = "first";
    const first = store.getSnapshot().activeDocId;
    held.add("copy_assets");
    const saving = store.saveNow();
    await tick();
    store.newDocument();
    await release();
    await saving;
    expect(writes).toEqual([]);
    expect(store.hasUnsavedChanges()).toBe(true);
    // The new map still has no file, and its pictures go to the scratch one.
    await put(assets, "other");
    expect(files.get(SCRATCH)!.has("other")).toBe(true);
    expect(files.get(FILE)!.has("other")).toBe(false);
    // Back on the first map, the save works.
    await store.switchToDoc(first);
    await store.saveNow();
    expect(writes).toEqual([{ path: FILE, documentId: first }]);
  });
});

it("collecting images stops when another map is opened", async () => {
  const { store, assets } = desktop();
  for (const id of ["a", "b", "c"]) await put(assets, id);
  vi.stubGlobal("confirm", () => true);
  g.window!.confirm = () => true;
  held.add("delete_asset");
  const collecting = store.gcOrphans();
  for (let i = 0; i < 20 && waiting.length === 0; i++) await tick();
  expect(waiting.length).toBe(1);
  store.newDocument();
  await release();
  await collecting;
  expect(files.get(SCRATCH)!.size).toBe(2); // only the one already on its way
});
