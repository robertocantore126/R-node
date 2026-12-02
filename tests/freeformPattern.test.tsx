// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorStore } from "../src/editor/store";
import { StoreContext } from "../src/editor/context";
import { asGridPattern } from "../src/render/theme";
import { Renderer, type RenderState } from "../src/render/renderer";
import { sheetToSvg } from "../src/export/svg";
import { HEURISTIC_MEASURER } from "../src/layout/measure";
import { Inspector } from "../src/ui/Inspector";
import { NodeContextMenu } from "../src/ui/NodeContextMenu";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setupStore() {
  const store = new EditorStore({ label: "test", async load() { return []; }, async save() {} });
  store.createFreeformTopic(store.sheet.rootNodeId);
  const board = store.doc.requireNode(store.getSnapshot().selection[0]);
  return { store, board };
}

interface RecordedCall {
  op: string;
  args: unknown[];
}

function makeRecordingCanvas(calls: RecordedCall[]): HTMLCanvasElement {
  const ctx = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "measureText") return (text: string) => ({ width: text.length * 8 });
        if (prop === "createPattern") return () => ({});
        return (...args: unknown[]) => {
          calls.push({ op: String(prop), args });
        };
      },
      set() {
        return true;
      },
    },
  ) as unknown as CanvasRenderingContext2D;
  return {
    width: 1200,
    height: 800,
    getContext: () => ctx,
  } as unknown as HTMLCanvasElement;
}

describe("freeform topic static dots", () => {
  it("keeps the original 5 map-level patterns in theme.ts", () => {
    for (const p of ["lines", "dots", "graph", "fine", "none"] as const) {
      expect(asGridPattern(p)).toBe(p);
    }
    for (const extra of ["ruled", "notebook", "cross", "isometric", "hex", "diagonal", "checker"]) {
      expect(asGridPattern(extra)).toBeUndefined();
    }
  });

  it("renders static world-space dots inside freeform topics regardless of map grid or zoom", () => {
    const { store, board } = setupStore();
    const calls: RecordedCall[] = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") return makeRecordingCanvas(calls);
      return origCreate(tag);
    }) as typeof document.createElement);

    const renderer = new Renderer(makeRecordingCanvas(calls));
    const renderAt = (scale: number, mapGrid: RenderState["grid"]): RecordedCall[] => {
      calls.length = 0;
      renderer.render({
        sheet: store.sheet,
        camera: { x: board.position.x + 360, y: board.position.y + 240, scale },
        viewW: 1200,
        viewH: 800,
        selection: new Set(),
        editingId: null,
        hoverId: null,
        drop: null,
        themeName: "light",
        grid: mapGrid,
      });
      const clipStart = calls.findIndex((c) => c.op === "clip");
      if (clipStart < 0) return [];
      const clipEnd = calls.findIndex((c, i) => i > clipStart && c.op === "restore");
      return calls.slice(clipStart + 1, clipEnd > clipStart ? clipEnd : calls.length);
    };

    // Freeform draws dots even when the map grid is "lines" or "none".
    for (const mapGrid of ["lines", "none"] as const) {
      const inner = renderAt(1, mapGrid);
      const arcs = inner.filter((c) => c.op === "arc");
      expect(arcs.length).toBeGreaterThan(0);
      expect(arcs.every((a) => a.args[2] === 1.5)).toBe(true);
    }

    // Across zoom levels (0.5x, 1x, 2x), world dot radius stays 1.5 and spacing stays 20.
    const arcsHalf = renderAt(0.5, "none").filter((c) => c.op === "arc");
    const arcsTwo = renderAt(2, "none").filter((c) => c.op === "arc");
    expect(arcsHalf.length).toBeGreaterThan(0);
    expect(arcsTwo.length).toBeGreaterThan(0);
    expect(arcsHalf.every((a) => a.args[2] === 1.5)).toBe(true);
    expect(arcsTwo.every((a) => a.args[2] === 1.5)).toBe(true);
    const xsTwo = Array.from(new Set(arcsTwo.map((a) => Number(a.args[0])))).sort((a, b) => a - b);
    expect(xsTwo[1] - xsTwo[0]).toBe(20);

    // At extreme zoom-out (20 * 0.1 = 2 <= 4 px), dots skip drawing cleanly.
    const arcsTiny = renderAt(0.1, "none").filter((c) => c.op === "arc");
    expect(arcsTiny).toHaveLength(0);
  });

  it("exports SVG dot pattern on freeform topics", async () => {
    const { store } = setupStore();
    const out = await sheetToSvg(store.sheet, {
      background: "#ffffff",
      measurer: HEURISTIC_MEASURER,
      colorOf: () => ({ fill: "#ffffff", text: "#000000" }),
      linkColorOf: () => "#aaaaaa",
    });
    expect(out.svg).toContain('<pattern id="ff-dots-');
    expect(out.svg).toContain('width="20" height="20"');
    expect(out.svg).toContain('r="1.5"');
    expect(out.svg).toContain('fill="url(#ff-dots-');
  });

  it("removes the pattern picker UI from Inspector and NodeContextMenu", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { store, board } = setupStore();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <StoreContext.Provider value={store}>
            <Inspector />
            <NodeContextMenu menu={{ x: 20, y: 20, nodeId: board.id }} onClose={() => {}} />
          </StoreContext.Provider>,
        ),
      );
      expect(container.querySelector(".pattern-trigger")).toBeNull();
      expect(container.querySelector(".pattern-tile")).toBeNull();
      expect(container.textContent).not.toContain("Background pattern");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
