/** Pen and highlighter on map topics, and the size/colour tools for selected text. */
import { describe, expect, it } from "vitest";
import { ListItemNode, ListNode } from "@lexical/list";
import { createEditor, $createRangeSelection, $getRoot, $isTextNode, $setSelection, type LexicalEditor } from "lexical";
import { EditorStore } from "../src/editor/store";
import type { InkStroke, MindNode, TextRun } from "../src/core/types";
import { sheetToSvg } from "../src/export/svg";
import { HEURISTIC_MEASURER } from "../src/layout/measure";
import { inkOrigin, inkOutsets } from "../src/layout/inkOrigin";
import { hexToHsv, hsvToHex } from "../src/ui/colorWheel";
import { editorStateToRuns, setEditorRuns } from "../src/ui/lexicalRuns";
import { applyTextColor, scaleTextSize } from "../src/ui/TextTools";

const settle = (s: EditorStore): void => (s as unknown as { settleLayoutNow(): void }).settleLayoutNow();
const stroke = (extra: Partial<InkStroke> = {}): InkStroke => ({ width: 3, path: [0, 0, 20, 0, 40, 0], ...extra });

function map(): { store: EditorStore; id: string } {
  const store = new EditorStore({ label: "test", load: async () => [], save: async () => {} });
  store.select(store.sheet.rootNodeId);
  store.createChild();
  store.cancelEdit();
  return { store, id: store.doc.node(store.sheet.rootNodeId)!.childrenIds[0] };
}

describe("pen on a map topic", () => {
  it("draws, erases and undoes like on a canvas", () => {
    const { store, id } = map();
    expect(store.canInk(id)).toBe(true);
    store.addInkStroke(id, stroke());
    store.addInkStroke(id, stroke({ mark: true }));
    const ink = store.doc.node(id)!.style.ink!;
    expect(ink).toHaveLength(2);
    store.eraseInkStrokes(id, new Set([ink[0]]));
    expect(store.doc.node(id)!.style.ink).toEqual([stroke({ mark: true })]);
    store.undo();
    expect(store.doc.node(id)!.style.ink).toHaveLength(2);
  });

  it("does not write on an item of a canvas itself: there the canvas takes the ink", () => {
    const { store } = map();
    store.createFreeformTopic();
    store.cancelEdit();
    const canvas = Object.values(store.sheet.nodes).find((n) => n.style.freeform)!.id;
    store.createFreeformItem(canvas);
    store.cancelEdit();
    expect(store.canInk(canvas)).toBe(true);
    expect(store.canInk(store.doc.node(canvas)!.childrenIds[0])).toBe(false);
  });

  it("stays on its word when the box grows to both sides", () => {
    const n = { style: {} } as MindNode;
    const small = inkOrigin({ x: 0, y: 0, w: 100, h: 40 }, n, null);
    const wide = inkOrigin({ x: -50, y: 0, w: 200, h: 40 }, n, null);
    expect(wide).toEqual(small);
  });

  it("reaches past the border by the same amount wherever the topic lies", () => {
    const n = { style: { ink: [stroke({ path: [-200, 5, 0, 5] })] } } as MindNode;
    const at = (x: number): number => inkOutsets({ x, y: x, w: 100, h: 40 } as { w: number; h: number }, n, null).left;
    expect(at(0)).toBeGreaterThan(100);
    expect(at(500)).toBe(at(0));
  });

  it("exports the highlighter see-through and the pen solid", async () => {
    const { store, id } = map();
    const svg = async (): Promise<string> => {
      settle(store);
      return (await sheetToSvg(store.sheet, {
        measurer: HEURISTIC_MEASURER, colorOf: () => ({ fill: "#ffffff", text: "#000000" }), linkColorOf: () => "#888888", background: null,
      })).svg;
    };
    store.addInkStroke(id, stroke({ color: "#123456" }));
    const pen = await svg();
    expect(pen).toContain("#123456");
    expect(pen).not.toContain("0.42");
    store.addInkStroke(id, stroke({ color: "#facc15", mark: true }));
    expect(await svg()).toContain("0.42");
  });
});

describe("size and colour of selected text", () => {
  const edit = (runs: TextRun[], from: number, to: number): LexicalEditor => {
    const editor = createEditor({ nodes: [ListNode, ListItemNode], onError: (e) => { throw e; } });
    setEditorRuns(editor, runs);
    editor.update(() => {
      const sel = $createRangeSelection();
      const texts = $getRoot().getAllTextNodes().filter($isTextNode);
      const point = (offset: number, p: typeof sel.anchor): void => {
        for (const t of texts) {
          if (offset <= t.getTextContentSize()) return p.set(t.getKey(), offset, "text");
          offset -= t.getTextContentSize();
        }
      };
      point(from, sel.anchor);
      point(to, sel.focus);
      $setSelection(sel);
    }, { discrete: true });
    return editor;
  };
  const flush = (editor: LexicalEditor): TextRun[] => {
    editor.update(() => {}, { discrete: true });
    return editorStateToRuns(editor.getEditorState());
  };

  it("resizes the selected part only and keeps its other formatting", () => {
    const editor = edit([{ text: "one two", color: "#ff0000", bold: true }], 0, 3);
    scaleTextSize(editor, 2, 14);
    const runs = flush(editor);
    expect(runs).toMatchObject([{ text: "one", fontSize: 28, color: "#ff0000", bold: true }, { text: " two", color: "#ff0000", bold: true }]);
    expect(runs[1].fontSize).toBeUndefined();
  });

  it("keeps the proportions of mixed sizes, within limits", () => {
    const editor = edit([{ text: "aa", fontSize: 10 }, { text: "bb", fontSize: 20 }], 0, 4);
    scaleTextSize(editor, 1.5, 14);
    expect(flush(editor).map((r) => r.fontSize)).toEqual([15, 30]);
    scaleTextSize(editor, 100, 14);
    expect(flush(editor).map((r) => r.fontSize)).toEqual([96]);
  });

  it("colours the selected part only, keeps its size, and clears back", () => {
    const editor = edit([{ text: "one two", fontSize: 22 }], 4, 7);
    applyTextColor(editor, "#00aa00");
    expect(flush(editor)).toMatchObject([{ text: "one ", fontSize: 22 }, { text: "two", fontSize: 22, color: "#00aa00" }]);
    applyTextColor(editor, null);
    expect(flush(editor)).toEqual([{ text: "one two", fontSize: 22 }]);
  });

  it("the wheel gives back the colour it was opened with", () => {
    for (const c of ["#d43a3a", "#1a1a1a", "#ffffff", "#0088ff", "#8a2be2"]) expect(hsvToHex(hexToHsv(c))).toBe(c);
    expect(hsvToHex(hexToHsv("#f00"))).toBe("#ff0000");
    expect(hsvToHex(hexToHsv("rgb(0, 136, 255)"))).toBe("#0088ff");
  });
});
