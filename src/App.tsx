import { Component, useEffect, useMemo, type ReactNode } from "react";
import { useSyncExternalStore } from "react";
import { useStore } from "./editor/context";
import { handleShortcut } from "./editor/shortcuts";
import { viewSize } from "./editor/view";
import { Sidebar } from "./ui/Sidebar";
import { TopBar } from "./ui/TopBar";
import { CanvasView } from "./ui/CanvasView";
import { Outliner } from "./ui/Outliner";
import { Inspector } from "./ui/Inspector";
import { ShapeLibrary } from "./ui/ShapeLibrary";
import { WebSearchPanel } from "./ui/WebSearchPanel";
import { Palette } from "./ui/Palette";
import { SearchBar } from "./ui/SearchBar";
import { QuizWindow } from "./ui/QuizWindow";
import { AiDiagramWindow } from "./ui/AiDiagramWindow";
import { FlashcardWindow } from "./ui/FlashcardWindow";
import { InkRail } from "./ui/InkRail";

export function App(): JSX.Element {
  const store = useStore();
  const state = useSyncExternalStore(store.subscribe, store.getUiSnapshot);

  useEffect(() => {
    document.documentElement.dataset.theme = state.theme;
  }, [state.theme]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      const isField = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!target?.isContentEditable;
      if (isField) {
        // Save/Open must work even from a text field (Inspector title, doc
        // title, search…): blur it first so its onBlur commit fires, then run
        // the shortcut. Otherwise Ctrl+S falls through to the browser's
        // "Save page" dialog and nothing is saved.
        const mod = e.ctrlKey || e.metaKey;
        const key = e.key.toLowerCase();
        // Ctrl+F / Ctrl+Shift+F too: "find" belongs to the map even while a
        // field (Inspector, doc title…) has focus, and pressing it there must
        // not fall through to the browser's own page find.
        if (mod && (key === "s" || key === "o" || key === "f")) {
          e.preventDefault();
          (target as HTMLElement).blur();
          if (handleShortcut(store, e, viewSize.w, viewSize.h)) e.preventDefault();
        }
        return;
      }
      if (handleShortcut(store, e, viewSize.w, viewSize.h)) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [store]);

  return (
    // .app is a two-column grid (sidebar + main). With the sidebar unmounted
    // the single remaining child would land in the first 264px slot and crush
    // the whole UI into it — the canvas went zero-width (blank) and the
    // inspector overflowed on the left. Switching the grid to one column keeps
    // main spanning the full window.
    <div className={`app${state.showSidebar ? "" : " app-no-sidebar"}`}>
      {state.showSidebar && <Sidebar />}
      {/* Phones only (styles.css): the sidebar is a drawer over the map, and
          a tap beside it closes it. Hidden on wider screens. */}
      {state.showSidebar && <div className="sidebar-backdrop" onClick={() => store.toggleSidebar()} />}

      <div className="main">
        <TopBar />

        <div className="workspace">
          <div className="canvas-area">
            <CanvasView />
            <InkRail />
            <SearchBar />
            {state.showOutliner && <Outliner />}
            {state.showWebSearch && <WebSearchPanel />}
          </div>
          {state.showInspector && (
            /* One grid item holding both panels: the Inspector scrolls in the
               space left over, the library keeps its share at the bottom. */
            <div className="rightcol">
              <Inspector />
              <ShapeLibrary />
            </div>
          )}
        </div>

        <StatusBar />
      </div>

      <Palette />

      {state.quizOpen && (
        <QuizWindow
          key={"groupId" in state.quizOpen ? `g:${state.quizOpen.groupId}:${state.quizOpen.quizId}` : `${state.quizOpen.nodeId}:${state.quizOpen.quizId}`}
        />
      )}
      {state.aiDiagramOpen && <AiDiagramWindow key={state.aiDiagramOpen.nodeId} nodeId={state.aiDiagramOpen.nodeId} />}
      {state.flashcardsOpen && (
        <FlashcardWindow
          key={"groupId" in state.flashcardsOpen ? `g:${state.flashcardsOpen.groupId}:${state.flashcardsOpen.deckId}` : `${state.flashcardsOpen.nodeId}:${state.flashcardsOpen.deckId}`}
        />
      )}

      {state.message && (
        <div className="toast" onClick={() => store.toast("")}>
          {state.message}
        </div>
      )}

    </div>
  );
}

/**
 * Last line of defence for the whole UI. A render error used to unmount
 * everything and leave a blank window — with the unsaved map still in memory
 * and no way to reach it. This keeps a way out: export the document as JSON,
 * then reload.
 */
export class AppErrorBoundary extends Component<{ onExport: () => void; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error): void {
    console.error("r-node: the interface crashed", error);
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div className="crash" style={{ padding: 24, font: "14px system-ui, sans-serif" }}>
        <h2>R-node hit an error</h2>
        <p>{this.state.error.message}</p>
        <p>Your map is still in memory. Export it before reloading.</p>
        <button className="btn" onClick={this.props.onExport}>Export map as JSON</button>{" "}
        <button className="btn" onClick={() => window.location.reload()}>Reload</button>
      </div>
    );
  }
}

function StatusBar(): JSX.Element {
  const store = useStore();
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  // This bar follows the camera, so it re-renders on every pan and zoom step;
  // the count walks the whole tree and only changes with the revision.
  const rev = store.revision;
  const doc = store.doc;
  const topicCount = useMemo(() => doc.visibleNodeCount, [doc, rev]);
  return (
    <footer className="statusbar">
      <span data-help="Current zoom" data-help-more="Zoom level of the map view. Ctrl+scroll to zoom, Ctrl+1 to fit the map.">{Math.round(state.camera.scale * 100)}%</span>
      <span className="sep">·</span>
      <span data-help="Topic count" data-help-more="How many topics the current map contains.">{state.selection.length > 0 ? `${state.selection.length} selected` : `${topicCount} topics`}</span>
      <span className="sep">·</span>
      <span className={state.sync} data-help="Save status" data-help-more="Saved: everything up to your last Save is on disk. Unsaved changes: nothing has been written since.">{state.sync === "saved" ? "Saved" : "Unsaved changes"}</span>
      {state.op && (
        <>
          <span className="sep">·</span>
          <span className="statusbar-op">
            <span className="statusbar-op-label">{state.op.label}</span>
            <span
              className={`statusbar-op-track${state.op.progress == null ? " indeterminate" : ""}`}
            >
              <span
                className="statusbar-op-fill"
                style={state.op.progress == null ? undefined : { width: `${Math.round(state.op.progress * 100)}%` }}
              />
            </span>
            {state.op.cancellable && (
              <button
                className="btn small"
                title="Cancel the running operation"
                onClick={() => store.cancelLongOp()}
              >
                Cancel
              </button>
            )}
          </span>
        </>
      )}
      <span className="spacer" />
      {state.relFrom && <span className="status-hint">Link mode: click a target</span>}
      {state.mode === "ink" && <span className="status-hint">{state.ink.tool === "marker" ? "Highlighter: drag over the text of a topic" : state.ink.tool === "eraser" ? "Eraser: drag over marks to remove them" : "Pen: draw on a topic or a freeform canvas"} · Escape to stop</span>}
      <span className="sep">·</span>
      <span>Enter/Tab create · drag to move · right-drag to pan · Ctrl+scroll to zoom</span>
    </footer>
  );
}
