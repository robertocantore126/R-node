import { describe, expect, it } from "vitest";
import { DocumentModel, uid } from "../src/core/doc";
import { applyOp, makeOp, type Op } from "../src/core/ops";
import { measureNode, MIN_TOPIC_W } from "../src/layout/measure";

function topic(fontSize: number, title = ""): ReturnType<DocumentModel["node"]> {
  const model = new DocumentModel(DocumentModel.blank("Small"));
  const id = uid("n");
  applyOp(model.sheet, makeOp<Op & { type: "createNode" }>("createNode", { id, nodeType: "subtopic", parentId: model.rootNode.id, index: 0, title }));
  const n = model.node(id)!;
  n.style = { ...n.style, fontSize, padding: Math.round(10 * Math.min(1, fontSize / 14) * 10) / 10 };
  return n;
}

describe("topic floors follow a small font", () => {
  it("keeps the old 84 px floor from 14 px up", () => {
    expect(measureNode(topic(14)!).w).toBe(MIN_TOPIC_W);
    expect(measureNode(topic(22)!).w).toBe(MIN_TOPIC_W);
  });

  it("shrinks an empty or short topic with its text", () => {
    const big = measureNode(topic(14)!);
    const small = measureNode(topic(4)!);
    expect(small.w).toBeLessThan(big.w / 2);
    expect(small.h).toBeLessThan(big.h / 2);
    expect(measureNode(topic(4, "Hi")!).w).toBeLessThan(MIN_TOPIC_W / 2);
  });
});
