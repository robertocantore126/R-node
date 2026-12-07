import { describe, expect, it } from "vitest";
import { DocumentModel, uid } from "../src/core/doc";
import { applyOp, makeOp, type Op } from "../src/core/ops";
import { clampOrbit, ORBIT_MAX_OUT } from "../src/core/orbit";
import { layoutSheet, measureNode } from "../src/layout/mindmap";

function addChild(model: DocumentModel, parentId: string, title: string): string {
  const id = uid("n");
  applyOp(model.sheet, makeOp<Op & { type: "createNode" }>("createNode", { id, nodeType: "subtopic", parentId, index: model.node(parentId)!.childrenIds.length, title }));
  return id;
}

describe("gravitating topics (Style.orbit)", () => {
  it("clamps so at most 2/3 sticks out on each axis", () => {
    const parent = { w: 300, h: 100 }, self = { w: 90, h: 30 };
    expect(clampOrbit({ x: -500, y: -500 }, parent, self)).toEqual({ x: -60, y: -20 });
    expect(clampOrbit({ x: 900, y: 900 }, parent, self)).toEqual({ x: 270, y: 90 });
    expect(clampOrbit({ x: 40, y: 10 }, parent, self)).toEqual({ x: 40, y: 10 });
    expect(ORBIT_MAX_OUT).toBeCloseTo(2 / 3);
  });

  it("sits on its parent's box and leaves the branch to the other children", () => {
    const model = new DocumentModel(DocumentModel.blank("Orbit"));
    const root = model.rootNode;
    const main = addChild(model, root.id, "A main topic with a long title");
    const sat = addChild(model, main, "Sat");
    const kid = addChild(model, main, "Ordinary child");

    const before = layoutSheet(model.sheet);
    const kidBefore = before.positions.get(kid)!;

    model.node(sat)!.style = { ...model.node(sat)!.style, orbit: { x: 20, y: -10 } };
    const res = layoutSheet(model.sheet);
    const pMain = res.positions.get(main)!;
    const pSat = res.positions.get(sat)!;
    expect(pSat.x).toBeCloseTo(pMain.x + 20, 5);
    expect(pSat.y).toBeCloseTo(pMain.y - 10, 5);
    // The ordinary child now has the column to itself: centred on its parent.
    const kidAfter = res.positions.get(kid)!;
    const mainH = measureNode(model.node(main)!).h, kidH = measureNode(model.node(kid)!).h;
    expect(kidAfter.y + kidH / 2).toBeCloseTo(pMain.y + mainH / 2, 5);
    expect(kidAfter.y).not.toBeCloseTo(kidBefore.y, 0);
  });

  it("is pulled back within reach when its stored offset is too far out", () => {
    const model = new DocumentModel(DocumentModel.blank("Orbit"));
    const root = model.rootNode;
    const sat = addChild(model, root.id, "Far");
    model.node(sat)!.style = { ...model.node(sat)!.style, orbit: { x: 5000, y: 5000 } };
    const res = layoutSheet(model.sheet);
    const pRoot = res.positions.get(root.id)!;
    const r = measureNode(root), s = measureNode(model.node(sat)!);
    const pSat = res.positions.get(sat)!;
    expect(pSat.x).toBeCloseTo(pRoot.x + r.w - s.w / 3, 0);
    expect(pSat.y).toBeCloseTo(pRoot.y + r.h - s.h / 3, 0);
  });
});
