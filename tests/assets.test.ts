import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IndexedDbAssetStore,
  collectOrphans,
  ensureStoragePersistent,
  getAssetStore,
  getStorageEstimate,
  referencedAssetIds,
  sha256Hex,
  type AssetBlob,
  type AssetLevel,
  type AssetMeta,
} from "../src/persist/assets";
import { DEFAULT_STRUCTURE, type MindNode, type Sheet } from "../src/core/types";

afterEach(() => {
  vi.restoreAllMocks();
});

function blob(text: string, mime = "image/png"): Blob {
  return new Blob([text], { type: mime });
}

/** The three levels for one asset. Dimensions are arbitrary but consistent. */
function makeLevels(originalText = "ORIGINAL-IMAGE-BYTES"): Record<AssetLevel, AssetBlob> {
  return {
    original: { blob: blob(originalText), w: 1200, h: 800 },
    large: { blob: blob("LARGE-1024"), w: 1024, h: 683 },
    small: { blob: blob("SMALL-256"), w: 256, h: 171 },
  };
}

function meta(overrides: Partial<Omit<AssetMeta, "id">> = {}): Omit<AssetMeta, "id"> {
  return { mime: "image/png", w: 1200, h: 800, bytes: 21, ...overrides };
}

let dbCounter = 0;
/** Each test gets its own in-memory database: no teardown races. */
function uniqueDb(): string {
  dbCounter += 1;
  return `rnode-assets-test-${dbCounter}`;
}

function nodeWithImage(id: string, imageId: string): MindNode {
  return {
    id,
    type: "subtopic",
    parentId: "root",
    childrenIds: [],
    title: "Node",
    titleRuns: [{ text: "Node" }],
    position: { x: 0, y: 0, manual: false },
    style: { image: imageId },
    collapsed: false,
    labels: [],
    markers: [],
    notes: "",
    task: null,
    metadata: { createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  };
}

function attachmentCard(id: string, name: string): Sheet["attachments"][number] {
  return { id, mime: "image/png", w: 1200, h: 800, bytes: 9, name };
}

function makeSheet(overrides: Partial<Sheet> = {}): Sheet {
  return {
    sheetId: "s1",
    title: "Test",
    structure: DEFAULT_STRUCTURE,
    rootNodeId: "root",
    nodes: {},
    relationships: [],
    boundaries: [],
    summaries: [],
    callouts: [],
    labels: [],
    zones: [],
    attachments: [],
    comments: [],
    presentation: {},
    ...overrides,
  };
}

describe("IndexedDbAssetStore", () => {
  it("addresses by content: the id is the SHA-256 of the original bytes", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());
    const id = await store.put(makeLevels("DUPLICATE-CHECK"), meta());
    expect(id).toBe(await sha256Hex(new TextEncoder().encode("DUPLICATE-CHECK")));
  });

  it("put twice with the same content returns the same id and does not duplicate", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());
    const id1 = await store.put(makeLevels(), meta({ name: "first.png" }));
    const id2 = await store.put(makeLevels(), meta({ name: "second.png" }));

    expect(id2).toBe(id1);
    // One record in the store, not two.
    expect(await store.list()).toEqual([id1]);
    // The existing data was not touched: the first write's name survives.
    expect((await store.meta(id1))?.name).toBe("first.png");
  });

  it("returns each of the three levels with their own bytes", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());
    const id = await store.put(makeLevels(), meta());

    const original = await store.get(id, "original");
    const large = await store.get(id, "large");
    const small = await store.get(id, "small");

    expect(await original?.text()).toBe("ORIGINAL-IMAGE-BYTES");
    expect(await large?.text()).toBe("LARGE-1024");
    expect(await small?.text()).toBe("SMALL-256");
  });

  it("returns null (not an exception) for an unknown id", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());
    await store.put(makeLevels(), meta());

    expect(await store.get("deadbeef", "original")).toBeNull();
    expect(await store.get("deadbeef", "small")).toBeNull();
    expect(await store.meta("deadbeef")).toBeNull();
  });

  it("size is the exact sum of every stored level (levels + meta row)", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());
    const id = await store.put(makeLevels(), meta());
    const fullMeta = (await store.meta(id))!;
    const expected =
      new TextEncoder().encode("ORIGINAL-IMAGE-BYTES").length +
      new TextEncoder().encode("LARGE-1024").length +
      new TextEncoder().encode("SMALL-256").length +
      new TextEncoder().encode(JSON.stringify(fullMeta)).length;
    expect(await store.size(id)).toBe(expected);
    // An unknown id weighs zero, not an error.
    expect(await store.size("deadbeef")).toBe(0);
  });

  it("putUnderId stores levels under a caller-supplied id and is idempotent", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());
    // The .rnode.zip importer case: no original to re-derive the address from.
    const foreignId = "a".repeat(64);
    const full: AssetMeta = { id: foreignId, mime: "image/png", w: 1200, h: 800, bytes: 21, name: "first.png" };
    await store.putUnderId(foreignId, makeLevels(), full);
    expect(await store.get(foreignId, "large")).not.toBeNull();
    expect((await store.meta(foreignId))?.id).toBe(foreignId);

    // First write wins: re-importing the same zip must not overwrite.
    await store.putUnderId(foreignId, makeLevels("OTHER"), { ...full, name: "second.png" });
    expect(await store.get(foreignId, "original")).not.toBeNull();
    expect((await store.meta(foreignId))?.name).toBe("first.png");
    expect((await store.list()).length).toBe(1);
  });

  it("meta exposes the original's dimensions and weight", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());
    const id = await store.put(
      makeLevels(),
      meta({ mime: "image/jpeg", name: "photo.jpg" }),
    );

    expect(await store.meta(id)).toEqual({
      id,
      mime: "image/jpeg",
      w: 1200,
      h: 800,
      bytes: 21,
      name: "photo.jpg",
    });
  });

  it("delete removes the asset and list stops reporting it", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());
    const keepId = await store.put(makeLevels("KEEP"), meta());
    const dropId = await store.put(makeLevels("DROP"), meta());

    await store.delete(dropId);

    expect(await store.list()).toEqual([keepId]);
    expect(await store.get(dropId, "original")).toBeNull();
    expect(await store.meta(dropId)).toBeNull();
    // The sibling asset is untouched.
    expect(await store.get(keepId, "original")).not.toBeNull();
  });

  it("F3 — concurrent puts of the same content are atomic: one record, first wins", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());

    // Release both digest calls at the same instant so the two puts race
    // through their existence checks instead of serializing. Without the
    // single-transaction put, both checks pass and the second write wins.
    let release: () => void = () => {};
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    let pending = 0;
    const realDigest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "digest").mockImplementation(
      async (...args: Parameters<SubtleCrypto["digest"]>) => {
        const out = await realDigest(...args);
        pending += 1;
        if (pending === 2) release();
        await barrier;
        return out;
      },
    );

    const [id1, id2] = await Promise.all([
      store.put(makeLevels(), meta({ name: "first.png" })),
      store.put(makeLevels(), meta({ name: "second.png" })),
    ]);

    expect(id2).toBe(id1);
    // One record, not two; the first writer's metadata survives.
    expect(await store.list()).toEqual([id1]);
    expect((await store.meta(id1))?.name).toBe("first.png");
  });
});

describe("referencedAssetIds", () => {
  it("roots are the nodes only: an unattached attachment card is not a root", () => {
    const sheet = makeSheet({
      attachments: [attachmentCard("card-only", "card.png")],
      nodes: { n1: nodeWithImage("n1", "via-node") },
    });

    expect(referencedAssetIds(sheet)).toEqual(new Set(["via-node"]));
  });
});

describe("collectOrphans", () => {
  it("F1 — reports orphan cards and orphan blobs, and deletes nothing", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());
    const viaNode = await store.put(makeLevels("VIA-NODE"), meta());
    const cardOnly = await store.put(makeLevels("CARD-ONLY"), meta());
    const blobOnly = await store.put(makeLevels("BLOB-ONLY"), meta());

    const sheet = makeSheet({
      // A card for B with no node behind it: garbage itself, not a root.
      attachments: [attachmentCard(cardOnly, "card.png")],
      // A node that references A.
      nodes: { n1: nodeWithImage("n1", viaNode) },
    });

    const report = await collectOrphans(sheet, store);

    // The orphaned card is reported as a card and as a blob (nothing in the
    // store references it either); C is a blob-only orphan.
    expect(report.cards).toEqual([cardOnly]);
    expect(report.blobs).toContain(cardOnly);
    expect(report.blobs).toContain(blobOnly);
    expect(report.blobs).not.toContain(viaNode);

    // Nothing was deleted: all three assets are still listed and readable.
    expect((await store.list()).sort()).toEqual([viaNode, cardOnly, blobOnly].sort());
    expect(await store.get(viaNode, "original")).not.toBeNull();
    expect(await store.get(cardOnly, "original")).not.toBeNull();
    expect(await store.get(blobOnly, "original")).not.toBeNull();
  });

  it("returns empty cards and blobs when every stored id is referenced", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());
    const id = await store.put(makeLevels(), meta());

    const sheet = makeSheet({ nodes: { n1: nodeWithImage("n1", id) } });
    expect(await collectOrphans(sheet, store)).toEqual({ cards: [], blobs: [] });
  });
});

describe("getAssetStore", () => {
  it("returns the same singleton instance every call", () => {
    const a = getAssetStore();
    const b = getAssetStore();
    expect(a).toBe(b);
  });

  it("picks IndexedDB when no Tauri global is present (the node test env)", () => {
    expect(getAssetStore()).toBeInstanceOf(IndexedDbAssetStore);
  });
});

describe("batched reads (getMany / metaMany)", () => {
  it("fetches multiple blobs and metas in one batch and skips missing ids", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());
    const id1 = await store.put(makeLevels("ASSET-1"), meta({ name: "one.png" }));
    const id2 = await store.put(makeLevels("ASSET-2"), meta({ name: "two.png" }));

    const blobs = await store.getMany([id1, "missing", id2, id1], "small");
    expect(blobs.size).toBe(2);
    expect(await blobs.get(id1)?.text()).toBe("SMALL-256");
    expect(await blobs.get(id2)?.text()).toBe("SMALL-256");

    const metas = await store.metaMany([id1, "missing", id2]);
    expect(metas.size).toBe(2);
    expect(metas.get(id1)?.name).toBe("one.png");
    expect(metas.get(id2)?.name).toBe("two.png");
  });
});

describe("storage persistence and batched writes", () => {
  it("handles navigator.storage.persist and estimate safely", async () => {
    expect(typeof (await ensureStoragePersistent())).toBe("boolean");
    const est = await getStorageEstimate();
    expect(est === null || (typeof est.usage === "number" && typeof est.quota === "number")).toBe(true);
  });

  it("putMany stores a batch in one transaction and skips duplicates", async () => {
    const store = new IndexedDbAssetStore(uniqueDb());
    const m1: AssetMeta = { id: "batch-1", mime: "image/png", w: 100, h: 100, bytes: 10, name: "1.png" };
    const m2: AssetMeta = { id: "batch-2", mime: "image/png", w: 200, h: 200, bytes: 20, name: "2.png" };
    await store.putMany([
      { id: "batch-1", levels: makeLevels("B1"), meta: m1 },
      { id: "batch-2", levels: makeLevels("B2"), meta: m2 },
      { id: "batch-1", levels: makeLevels("B1-DUP"), meta: { ...m1, name: "dup.png" } },
    ]);
    expect((await store.list()).sort()).toEqual(["batch-1", "batch-2"]);
    expect((await store.meta("batch-1"))?.name).toBe("1.png");
    expect(await (await store.get("batch-2", "original"))?.text()).toBe("B2");
  });
});

describe("small pictures", () => {
  it("a small picture is stored once and still read at every level", async () => {
    const db = new IndexedDbAssetStore("once"), blob = new Blob(["12345678"]);
    const l = { blob, w: 2, h: 2 }, meta: AssetMeta = { id: "x", mime: "image/png", w: 2, h: 2, bytes: 8 };
    const metaBytes = JSON.stringify(meta).length;
    await db.putUnderId("x", { original: l, large: l, small: l }, meta);
    await db.putMany([{ id: "y", levels: { original: l, large: l, small: { ...l, blob: new Blob(["12"]) } }, meta }]);
    expect(await db.size("x")).toBe(8 + metaBytes);
    expect(await db.size("y")).toBe(10 + metaBytes);
    for (const level of ["original", "large", "small"] as const) {
      expect(await db.get("x", level)).not.toBeNull();
      expect((await db.getMany(["x", "y"], level)).size).toBe(2);
    }
    expect(await db.get("gone", "large")).toBeNull();
  });
});
