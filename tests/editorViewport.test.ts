/** The browser must not be able to scroll the map away, and bullets stay in their column. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("src/styles.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\r/g, "");
const rule = (selector: string): string => css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";

describe("editing a topic taller than the screen", () => {
  it("cannot scroll the map area", () => {
    expect(rule(".canvas-wrap").match(/overflow: \w+/g)?.at(-1)).toBe("overflow: clip");
  });
  it("keeps the bullet inside its own column", () => {
    expect(rule(".topic-rich-editable li::before")).toContain("text-indent: 0");
  });
});
