/** Colour maths for the live wheel in TextTools.tsx. ColorWheelPanel.tsx is the
 *  larger one: it reports on release only and has a field that takes the focus,
 *  which would close the topic editor. */

/** Hue 0..360, saturation and value 0..1: what a colour wheel moves in. */
export interface Hsv { h: number; s: number; v: number }

/** Any #rgb / #rrggbb / rgb() colour; anything else reads as black. */
export function hexToHsv(color: string): Hsv {
  let r = 0, g = 0, b = 0;
  const hex = /^#([0-9a-f]{3,8})$/i.exec(color.trim())?.[1];
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(color.trim());
  if (hex) {
    const full = hex.length < 6 ? [...hex.slice(0, 3)].map((c) => c + c).join("") : hex;
    [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
  } else if (rgb) [r, g, b] = [1, 2, 3].map((i) => Number(rgb[i]) / 255);
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  const h = d === 0 ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s: max === 0 ? 0 : d / max, v: max };
}

export function hsvToHex({ h, s, v }: Hsv): string {
  const f = (n: number): string => {
    const k = (n + h / 60) % 6;
    return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1)))).toString(16).padStart(2, "0");
  };
  return `#${f(5)}${f(3)}${f(1)}`;
}
