/**
 * What appears round selected text in the topic editor: brackets with a size
 * handle at the top-right corner, and a colour wheel beside it.
 *
 * Drawn outside the scaled box (like the toolbar), so it keeps its size at any
 * zoom. Nothing here may take the focus: the editor commits and closes on blur.
 */
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { $patchStyleText } from "@lexical/selection";
import { $getSelection, $isRangeSelection, $isTextNode, type EditorState, type LexicalEditor } from "lexical";
import { addRecentColor, getRecentColors } from "../editor/recentColors";
import { hexToHsv, hsvToHex, type Hsv } from "./colorWheel";

export const TEXT_SIZE_MIN = 8;
export const TEXT_SIZE_MAX = 96;

/** Colour (null: back to the topic's own) for the selected text only. */
export function applyTextColor(editor: LexicalEditor, color: string | null): void {
  editor.update(() => {
    const sel = $getSelection();
    if (sel) $patchStyleText(sel, { color });
  });
}

const sizeOf = (css: string | null | undefined, base: number): number => {
  const m = /([\d.]+)px/.exec(css ?? "");
  return m ? Number(m[1]) : base;
};

/** Multiply the size of every selected word, so mixed sizes keep their
 *  proportions; null takes the text back to the topic's own size. */
export function scaleTextSize(editor: LexicalEditor, factor: number | null, base: number): void {
  editor.update(() => {
    const sel = $getSelection();
    if (!sel) return;
    if (factor === null) return $patchStyleText(sel, { "font-size": null });
    $patchStyleText(sel, {
      "font-size": (current: string | null) => `${Math.round(Math.max(TEXT_SIZE_MIN, Math.min(TEXT_SIZE_MAX, sizeOf(current, base) * factor)))}px`,
    });
  });
}

interface Tools {
  /** The selected text, in pixels from the editor box's corner. */
  x: number; y: number; w: number; h: number;
  size: number;
  color: string | null;
}

const keep = (e: { preventDefault(): void; stopPropagation(): void }): void => {
  e.preventDefault();
  e.stopPropagation();
};

export function TextTools({ editor, base, textColor }: { editor: LexicalEditor; base: number; textColor: string }): JSX.Element {
  const holder = useRef<HTMLDivElement>(null);
  const [tools, setTools] = useState<Tools | null>(null);
  const [wheel, setWheel] = useState(false);
  const drag = useRef<{ x: number; y: number; state: EditorState } | null>(null);
  const [sizing, setSizing] = useState(false);

  const measure = useRef<() => void>(() => {});
  measure.current = () => {
    const root = editor.getRootElement();
    const at = holder.current?.getBoundingClientRect();
    const dom = window.getSelection();
    let next: Tools | null = null;
    if (root && at && dom && dom.rangeCount > 0 && !dom.isCollapsed && root.contains(dom.anchorNode)) {
      const r = dom.getRangeAt(0).getBoundingClientRect();
      editor.getEditorState().read(() => {
        const sel = $getSelection();
        if (!$isRangeSelection(sel) || sel.isCollapsed()) return;
        const first = sel.getNodes().find($isTextNode);
        const css = first?.getStyle() ?? "";
        next = {
          x: r.left - at.left, y: r.top - at.top, w: r.width, h: r.height,
          size: sizeOf(/font-size:[^;]+/.exec(css)?.[0], base),
          color: /color:\s*(#[0-9a-f]+)/i.exec(css)?.[1] ?? null,
        };
      });
    }
    setTools((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
    if (!next && !drag.current) setWheel(false);
  };

  // Every render: the zoom, the pan or the box's own growth moved the text.
  useLayoutEffect(() => measure.current());
  useEffect(() => {
    const onChange = (): void => measure.current();
    document.addEventListener("selectionchange", onChange);
    const off = editor.registerUpdateListener(onChange);
    return () => {
      document.removeEventListener("selectionchange", onChange);
      off();
    };
  }, [editor]);

  const onSizeDown = (e: RPointerEvent<HTMLElement>): void => {
    keep(e);
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, state: editor.getEditorState() };
    setSizing(true);
  };
  const onSizeMove = (e: RPointerEvent<HTMLElement>): void => {
    const d = drag.current;
    if (!d) return;
    keep(e);
    // Always from the sizes at the press: rounding never piles up.
    const pull = e.clientX - d.x - (e.clientY - d.y);
    editor.setEditorState(d.state);
    scaleTextSize(editor, Math.exp(pull / 180), base);
  };
  const onSizeUp = (e: RPointerEvent<HTMLElement>): void => {
    if (!drag.current) return;
    keep(e);
    drag.current = null;
    setSizing(false);
  };

  return (
    <div ref={holder} className="text-tools">
      {tools && (
        <>
          <div className="text-tools-frame" style={{ left: tools.x - 4, top: tools.y - 2, width: tools.w + 8, height: tools.h + 4 }} />
          <div
            className="text-size-handle"
            role="slider"
            aria-label="Text size"
            aria-valuemin={TEXT_SIZE_MIN}
            aria-valuemax={TEXT_SIZE_MAX}
            aria-valuenow={tools.size}
            title="Drag to change the text size · double-click for the normal size"
            style={{ left: tools.x + tools.w + 4, top: tools.y - 2 }}
            onMouseDown={keep}
            onPointerDown={onSizeDown}
            onPointerMove={onSizeMove}
            onPointerUp={onSizeUp}
            onPointerCancel={onSizeUp}
            onDoubleClick={(e) => { keep(e); scaleTextSize(editor, null, base); }}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2 10 10 2M6 2h4v4M2 6v4h4" />
            </svg>
            {sizing && <span className="text-size-value">{tools.size}</span>}
          </div>
          <button
            type="button"
            className="text-color-button"
            aria-label="Text colour"
            aria-expanded={wheel}
            title="Text colour"
            style={{ left: tools.x + tools.w + 14, top: tools.y + tools.h / 2 }}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={keep}
            onClick={() => setWheel((on) => !on)}
          />
          {wheel && (
            <ColorWheel
              x={tools.x + tools.w + 14}
              y={tools.y + tools.h / 2 + 16}
              color={tools.color ?? textColor}
              onChange={(c) => applyTextColor(editor, c)}
            />
          )}
        </>
      )}
    </div>
  );
}

const WHEEL = 132;

function ColorWheel({ x, y, color, onChange }: { x: number; y: number; color: string; onChange: (color: string | null) => void }): JSX.Element {
  // Kept here, not read back from the text: grey has no hue to read back.
  const [hsv, setHsv] = useState<Hsv>(() => {
    // Dark text would open a black wheel with no colours to see.
    const c = hexToHsv(color);
    return c.v < 0.4 ? { ...c, v: 1 } : c;
  });
  const [recent] = useState(getRecentColors);
  const box = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState({ x: 0, y: 0 });
  useLayoutEffect(() => {
    // Stay on screen.
    const area = box.current?.closest(".canvas-wrap")?.getBoundingClientRect();
    const r = box.current?.getBoundingClientRect();
    if (!area || !r) return;
    setShift({ x: Math.min(0, area.right - 8 - r.right), y: r.bottom > area.bottom - 8 ? -(r.height + 34) : 0 });
  }, []);

  const pick = (next: Hsv): void => {
    setHsv(next);
    onChange(hsvToHex(next));
  };
  const track = (move: (e: RPointerEvent<HTMLElement>, r: DOMRect) => void) => ({
    onPointerDown: (e: RPointerEvent<HTMLElement>): void => {
      keep(e);
      e.currentTarget.setPointerCapture(e.pointerId);
      move(e, e.currentTarget.getBoundingClientRect());
    },
    onPointerMove: (e: RPointerEvent<HTMLElement>): void => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) move(e, e.currentTarget.getBoundingClientRect());
    },
    onPointerUp: (): void => addRecentColor(hsvToHex(hsv)),
  });
  const angle = (hsv.h * Math.PI) / 180;
  return (
    <div ref={box} className="text-color-wheel" style={{ left: x + shift.x, top: y + shift.y }} onMouseDown={keep} onPointerDown={(e) => e.stopPropagation()}>
      <div
        className="wheel-disc"
        aria-label="Hue and saturation"
        style={{ width: WHEEL, height: WHEEL }}
        {...track((e, r) => {
          const dx = e.clientX - r.left - r.width / 2, dy = e.clientY - r.top - r.height / 2;
          const h = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
          pick({ h, s: Math.min(1, Math.hypot(dx, dy) / (r.width / 2)), v: hsv.v });
        })}
      >
        <div className="wheel-dark" style={{ opacity: 1 - hsv.v }} />
        <div
          className="wheel-dot"
          style={{ left: WHEEL / 2 + (Math.cos(angle) * hsv.s * WHEEL) / 2, top: WHEEL / 2 + (Math.sin(angle) * hsv.s * WHEEL) / 2, background: hsvToHex(hsv) }}
        />
      </div>
      <div
        className="wheel-light"
        aria-label="Brightness"
        style={{ background: `linear-gradient(to right, #000, ${hsvToHex({ ...hsv, v: 1 })})` }}
        {...track((e, r) => pick({ ...hsv, v: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) }))}
      >
        <div className="wheel-dot" style={{ left: `${hsv.v * 100}%`, top: "50%", background: hsvToHex(hsv) }} />
      </div>
      <div className="wheel-row">
        <button type="button" className="wheel-auto" title="The topic's own text colour" onClick={() => onChange(null)}>Auto</button>
        {recent.slice(0, 5).map((c) => (
          <button key={c} type="button" className="wheel-swatch" title={c} aria-label={`Text colour ${c}`} style={{ background: c }} onClick={() => pick(hexToHsv(c))} />
        ))}
      </div>
    </div>
  );
}
