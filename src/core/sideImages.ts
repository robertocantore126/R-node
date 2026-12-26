/** Pictures on the outside of a topic's border: the stored data (geometry in layout/sideImages.ts). */
import type { SideImage, Style } from "./types";

/** The style with this list of side pictures; an empty list leaves no field. */
export function withSides(style: Style, list: SideImage[]): Style {
  const { sideImages: _old, ...rest } = style;
  return list.length > 0 ? { ...rest, sideImages: list } : rest;
}

/** The side pictures of a topic; anything malformed in a loaded file is skipped. */
export function sideImages(style: Style): SideImage[] {
  const list = style.sideImages as unknown;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (s: SideImage) =>
      !!s && typeof s.id === "string" && s.id !== "" &&
      (s.side === "top" || s.side === "right" || s.side === "bottom" || s.side === "left") &&
      Number.isFinite(s.at) && Number.isFinite(s.w) && s.w > 0
  );
}
