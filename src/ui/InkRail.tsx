import { useSyncExternalStore, type MouseEvent } from "react";
import { useStore } from "../editor/context";
import { INK_MARK_MAX_WIDTH, INK_MAX_WIDTH, INK_MIN_WIDTH } from "../core/ink";

/** Keep focus on the map: a focused button would catch the next Enter. */
const keepFocus = (e: MouseEvent): void => e.preventDefault();

/** Pen, highlighter and eraser, floating at the top left of the map. */
export function InkRail(): JSX.Element {
  const store = useStore();
  const { mode, ink } = useSyncExternalStore(store.subscribe, store.getUiSnapshot);
  const penOn = mode === "ink" && ink.tool === "pen";
  const markerOn = mode === "ink" && ink.tool === "marker";
  const eraserOn = mode === "ink" && ink.tool === "eraser";
  return (
    <div className="ink-rail" role="toolbar" aria-label="Handwriting" aria-orientation="vertical">
      <button
        className={penOn ? "on" : ""}
        aria-label="Pen"
        aria-pressed={penOn}
        data-help="Pen"
        data-help-more="Write or draw on a topic or a freeform canvas. Click again, or press Escape, to stop."
        onMouseDown={keepFocus}
        onClick={() => store.pickInkTool("pen")}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
      </button>
      <button
        className={markerOn ? "on" : ""}
        aria-label="Highlighter"
        aria-pressed={markerOn}
        data-help="Highlighter"
        data-help-more="Drag over text on a topic or a freeform canvas to mark it. Click again, or press Escape, to stop."
        onMouseDown={keepFocus}
        onClick={() => store.pickInkTool("marker")}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m9 11-5 5v4h6l3-3" />
          <path d="m21 12-4.5 4.5a2 2 0 0 1-2.8 0l-4.2-4.2a2 2 0 0 1 0-2.8L14 5" />
        </svg>
      </button>
      <button
        className={eraserOn ? "on" : ""}
        aria-label="Eraser"
        aria-pressed={eraserOn}
        data-help="Eraser"
        data-help-more="Drag over pen or highlighter marks to remove whole strokes. Click again, or press Escape, to stop."
        onMouseDown={keepFocus}
        onClick={() => store.pickInkTool("eraser")}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m7 21-4.3-4.3a1 1 0 0 1 0-1.4l10-10a1 1 0 0 1 1.4 0l6.6 6.6a1 1 0 0 1 0 1.4L13 21" />
          <path d="M22 21H7" />
          <path d="m5 11 9 9" />
        </svg>
      </button>
      {(penOn || markerOn) && (
        <div className="ink-width">
          <input
            type="color"
            className="ink-color"
            value={markerOn ? ink.markColor : ink.color ?? "#111827"}
            aria-label={markerOn ? "Highlighter colour" : "Pen colour"}
            title={markerOn ? "Highlighter colour" : "Pen colour"}
            onChange={(e) => store.setInkSettings(markerOn ? { markColor: e.target.value } : { color: e.target.value })}
          />
          <input
            type="range"
            min={INK_MIN_WIDTH}
            max={markerOn ? INK_MARK_MAX_WIDTH : INK_MAX_WIDTH}
            step={1}
            value={markerOn ? ink.markWidth : ink.width}
            aria-label={markerOn ? "Highlighter thickness in pixels" : "Pen thickness in pixels"}
            onChange={(e) => store.setInkSettings(markerOn ? { markWidth: Number(e.target.value) } : { width: Number(e.target.value) })}
            // Hand the keyboard back, so P and Escape keep working after a drag.
            onPointerUp={(e) => e.currentTarget.blur()}
          />
          <span>{markerOn ? ink.markWidth : ink.width} px</span>
        </div>
      )}
    </div>
  );
}
