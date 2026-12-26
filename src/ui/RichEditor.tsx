/**
 * RichEditor — the ONE HTML overlay for topic editing (Lexical).
 *
 * Architecture (hybrid scoped):
 *  - The canvas renders every non-editing node as cached rich text;
 *  - while editing, this single Lexical overlay owns the node (the renderer
 *    skips it, so no ghosting);
 *  - at most one overlay exists at any time — starting a new edit unmounts
 *    the previous one (CanvasView keys it by editingId);
 *  - Lexical's HistoryPlugin is intentionally absent: undo/redo lives ONLY in
 *    the store's op history. The editor is a pure draft generator that pushes
 *    TextRun[] into the store on every change (editingDraftRuns), and the
 *    store applies the final setTitle op on commit.
 *  - Wheel pan/zoom keeps working while editing: CanvasView positions this
 *    overlay from the store camera on every render, so the overlay stays
 *    glued to the node even while the map moves under it.
 */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import { ListPlugin } from "@lexical/react/LexicalListPlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $getRoot, $getSelection, COMMAND_PRIORITY_HIGH, FORMAT_TEXT_COMMAND, INSERT_TAB_COMMAND, PASTE_COMMAND, type LexicalEditor, type TextFormatType } from "lexical";
import { HeadingNode } from "@lexical/rich-text";
import { ListItemNode, ListNode } from "@lexical/list";
import { useStore } from "../editor/context";
import type { EditorStore } from "../editor/store";
import type { MindNode, TextRun } from "../core/types";
import { nodeRuns } from "../core/text";
import { BLOCK_GAP_FACTOR, BULLET_WIDTH_EM, CHART_SLOT_ALPHA, FONT_STACK, GALLERY_CAPTION_LINE_H, GALLERY_CAPTION_SIZE, imageResolver, LINE_HEIGHT_FACTOR, positionedImageSlots, TEXT_INSET } from "../layout/measure";
import { getAssetStore } from "../persist/assets";
import { applyTextColor, TextTools } from "./TextTools";
import { trace } from "../dev/trace";
import { firstImageFile } from "../editor/externalImage";
import { editorStateToRuns, runsToParagraphNodes, setEditorRuns } from "./lexicalRuns";
import { htmlDropCensus, htmlToRuns, plainTextToRuns, sanitizeHtml } from "./pasteSanitizer";

/**
 * Lexical wants these NESTED under `text`. Flat keys (`textBold`) are silently
 * ignored, and it falls back to its default `<strong>`/`<em>`/`<u>` elements
 * wearing the browser's stylesheet instead of ours.
 *
 * That looked harmless and was not. `<strong>` means `font-weight: bolder`,
 * which is RELATIVE: on a topic already at 600 or 700 — every main topic, and
 * the root — it resolves to 900, and in a font with no 900 face nothing
 * changes on screen. Pressing Ctrl+B appeared to do nothing while the canvas,
 * which draws bold as an absolute 700, showed it. Hence "the hotkey registers
 * but I only see it in the rendering".
 *
 * The classes below are absolute, so the overlay and the canvas now agree on
 * the weight as well as the layout — a divergence the parity harness could not
 * catch, because it compares line boxes and baselines, not font weights.
 */
const editorTheme = {
  text: {
    bold: "rnode-text-bold",
    italic: "rnode-text-italic",
    underline: "rnode-text-underline",
    strikethrough: "rnode-text-strike",
    underlineStrikethrough: "rnode-text-underline rnode-text-strike",
  },
};

export function RichEditor({
  node,
  style,
  scale,
  colors,
}: {
  node: MindNode;
  style: CSSProperties;
  scale: number;
  /** Fill + text color the canvas paints this node with (see Renderer.nodeColors). */
  colors?: { fill: string; text: string };
}): JSX.Element {
  const store = useStore();
  const config = {
    namespace: "rnode-topic",
    nodes: [ListNode, ListItemNode, HeadingNode],
    theme: editorTheme,
    onError: (err: Error) => console.error("rich editor error", err),
  };
  const ns = node.style;
  // The overlay is laid out in WORLD units and scaled as a whole with a CSS
  // transform: fonts, paddings, the border and the block gaps then match the
  // canvas pixel-for-pixel at every zoom. (Scaling each property separately
  // broke the WYSIWYG: heading font-size was absolute px and the padding was
  // screen px, so the editor text inflated and wrapped elsewhere.)
  const sx = ns.textScaleX ?? 1;
  const sy = ns.textScaleY ?? 1;
  const decoration = [ns.underline ? "underline" : null, ns.strikethrough ? "line-through" : null].filter(Boolean).join(" ");
  const inner: CSSProperties = {
    width: Math.max(1, ((style.width as number) ?? 60) / (scale * sx)),
    height: Math.max(1, ((style.height as number) ?? 28) / (scale * sy)),
    fontSize: ns.fontSize ?? 14,
    lineHeight: LINE_HEIGHT_FACTOR,
    textAlign: (ns.align === "left" ? "left" : "center") as CSSProperties["textAlign"],
    // Everything the canvas paints the node with, so double-clicking a topic
    // does not change how it looks: same face, same weight, same emphasis,
    // same fill, same resolved text color.
    fontFamily: ns.fontFamily ?? FONT_STACK,
    fontWeight: ns.fontWeight ?? 400,
    fontStyle: ns.italic ? "italic" : "normal",
    textDecoration: decoration.length > 0 ? decoration : undefined,
    background: colors?.fill,
    color: colors?.text,
    transform: `scale(${scale * sx}, ${scale * sy})`,
    transformOrigin: "0 0",
  };
  // Shared block gap: the canvas advances BLOCK_GAP_FACTOR × line-height at
  // every block boundary (paragraph end, list item end) — the overlay applies
  // the identical rule via this CSS variable (see .topic-rich-editable).
  (inner as Record<string, string | number>)["--rnode-block-gap"] = `calc(${BLOCK_GAP_FACTOR} * ${LINE_HEIGHT_FACTOR}em)`;
  // Bullet column width, the same constant wrapRunLines indents list text by.
  (inner as Record<string, string | number>)["--rnode-bullet-w"] = `${BULLET_WIDTH_EM}em`;
  // The editable overlays the node's box EXACTLY like the canvas draws the
  // text: same wrap width (boxW − pad·2 − TEXT_INSET), and the block is
  // centered vertically by .topic-rich-inner (justify-content: center) exactly
  // as the renderer centers the bitmap.
  const pad = node.style.padding ?? 10;
  const editablePad: CSSProperties = {
    paddingTop: pad + 2,
    paddingBottom: pad + 2,
    paddingLeft: pad - 2,
    paddingRight: pad + TEXT_INSET - 2,
  };

  // The node's images reserve their rects around the editable (T12-3):
  // without them the box's text would sit where the image is and the box
  // would jump at the double click. Geometry comes from positionedImageSlots
  // (I9) — the same call the canvas and the layout use — so the overlay
  // cannot disagree with either about where a slot sits. All in world units
  // (the inner is scaled as a whole).
  const pos = positionedImageSlots(
    { x: 0, y: 0, w: Math.max(1, ((style.width as number) ?? 60) / scale), h: Math.max(1, ((style.height as number) ?? 60) / scale) },
    node,
    imageResolver(store.sheet)
  );
  // A chart's board is reserved like an image: its title is the only text
  // the overlay edits, and it sits above the board exactly as on the canvas.
  const hasImage = pos.items.length > 0 || !!pos.gallery?.chart;
  // Straight from the shared helper — NOT recomputed here. Adding IMAGE_GAP on
  // every side (the previous shape of these four lines) reserved a gap on
  // slots that hold no image, so a topic with only a top image opened its
  // editor with a text column 2 × IMAGE_GAP narrower than the canvas draws:
  // the text re-wrapped on the double click. Covered by dev/parity.html.
  const insets = pos.insets;

  return (
    <div
      className="topic-rich-editor"
      style={{
        left: style.left,
        top: style.top,
        width: style.width,
        height: style.height,
        transform: ns.rotation ? `rotate(${ns.rotation}deg)` : undefined,
        transformOrigin: "center center",
      }}
    >
      <LexicalComposer initialConfig={config}>
        {/* Outside the scaled box on purpose: inside it the toolbar shrank
            with the zoom (unreadable at 40%, huge at 300%). */}
        <Toolbar />
        <div className="topic-rich-inner" style={inner}>
          {pos.items.map((it) => (
            <NodeImageBlock key={it.slot} id={it.id} imgW={it.size.w} imgH={it.size.h} left={it.x} top={it.y} />
          ))}
          {/* The canvas does not paint a node while it is edited (I3), so a
              chart's slots are shown here, at the cells the canvas uses. */}
          {pos.gallery?.chart && pos.cells.map((c, i) => (
            <div key={`cell${i}`} contentEditable={false}>
              <div style={{ position: "absolute", left: c.x, top: c.y, width: c.w, height: c.h, background: "var(--text-muted)", opacity: CHART_SLOT_ALPHA }} />
              {c.id && c.crop && <NodeImageBlock id={c.id} imgW={c.pic.w} imgH={c.pic.h} left={c.pic.x} top={c.pic.y} />}
              {c.caption && c.captionH > 0 && (
                <div style={{ position: "absolute", left: c.x, top: c.captionY, width: c.w, height: c.captionH, overflow: "hidden", textAlign: "center", fontSize: GALLERY_CAPTION_SIZE, lineHeight: `${GALLERY_CAPTION_LINE_H}px`, fontWeight: 400, fontStyle: "normal", color: "var(--text-muted)" }}>
                  {c.caption}
                </div>
              )}
            </div>
          ))}
          <RichTextPlugin
            contentEditable={
              <ContentEditable
                className="topic-rich-editable"
                style={
                  hasImage
                    ? {
                        ...editablePad,
                        // The text lives in the middle column: below the top
                        // image, above the bottom one, between the side ones
                        // — same placement the canvas gives it.
                        position: "absolute",
                        top: insets.top,
                        left: insets.left,
                        right: insets.right,
                        bottom: insets.bottom,
                      }
                    : editablePad
                }
                ariaLabel="Edit topic"
                spellCheck={false}
                onBlur={() => store.commitEdit()}
              />
            }
            placeholder={null}
            ErrorBoundary={LexicalErrorBoundary}
          />
        </div>
        <SelectionTools base={ns.fontSize ?? 14} textColor={colors?.text ?? "#1a1a1a"} />
        <ListPlugin />
        <DraftSyncPlugin store={store} node={node} />
        <PasteSanitizerPlugin onImage={(file) => void store.pasteImageFile(file, node.id)} />
        <KeysPlugin store={store} />
        <CaretInViewPlugin store={store} />
      </LexicalComposer>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Reserved image block (T12-3): non-editable, sized to the node's image rect,
// sitting above the editable exactly where the canvas draws the image.
// ---------------------------------------------------------------------------

function NodeImageBlock({ id, imgW, imgH, left, top }: { id: string; imgW: number; imgH: number; left: number; top: number }): JSX.Element {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let created: string | null = null;
    void (async () => {
      // Resolved here, at use time: the store singleton must be picked in the
      // running environment, not at module scope (T18-D).
      const blob = await getAssetStore().get(id, "large");
      if (cancelled || !blob) return;
      created = URL.createObjectURL(blob);
      setUrl(created);
    })();
    return () => {
      cancelled = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [id]);
  return (
    <div
      contentEditable={false}
      style={{
        position: "absolute",
        top,
        left,
        width: imgW,
        height: imgH,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
        borderRadius: 4,
      }}
    >
      {url && <img src={url} alt="" draggable={false} style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain", display: "block" }} />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Keys: capture-phase listener on the editor root so we run BEFORE Lexical's
// bubble-phase handlers (Enter must commit, not insert a newline).
// ---------------------------------------------------------------------------

function KeysPlugin({ store }: { store: EditorStore }): null {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      // Inline formatting: Ctrl/Cmd+B / I / U toggle bold / italic /
      // underline on the current selection (or the pending format for the
      // next keystroke). Handled here, in capture phase, so the browser's
      // own contenteditable defaults never get a chance.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        const k = e.key.toLowerCase();
        const fmt: TextFormatType | null = k === "b" ? "bold" : k === "i" ? "italic" : k === "u" ? "underline" : null;
        if (fmt) {
          e.preventDefault();
          e.stopPropagation();
          editor.dispatchCommand(FORMAT_TEXT_COMMAND, fmt);
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        // Save while editing: commit the draft (editor stays open) so the
        // browser "Save page" dialog never eats the keystroke.
        e.preventDefault();
        e.stopPropagation();
        void store.saveNow();
        return;
      }
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        // Commit. Enter alone now breaks the line, so the keyboard needs a way
        // out that is not "click somewhere else".
        e.preventDefault();
        e.stopPropagation();
        store.commitEdit();
        return;
      }
      // Enter inserts a line break, like any text field. It used to commit,
      // which made a multi-line topic reachable only through Shift+Enter —
      // the opposite of what the key does everywhere else.
      if (e.key === "Enter") {
        e.stopPropagation();
        return; // Lexical inserts the break
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        store.cancelEdit();
        return;
      }
      if (e.key === "Tab") {
        // Keep focus inside the overlay; insert a literal tab char in the
        // title (matches the previous textarea behavior).
        e.preventDefault();
        e.stopPropagation();
        editor.dispatchCommand(INSERT_TAB_COMMAND, undefined);
        return;
      }
    };
    return editor.registerRootListener((root, prev) => {
      if (prev) prev.removeEventListener("keydown", handler, true);
      if (root) root.addEventListener("keydown", handler, true);
    });
  }, [editor, store]);
  return null;
}

// ---------------------------------------------------------------------------
// Caret in view: typing or moving the caret past the edge of the map pans the
// camera. Only the keyboard does it: opening a topic must not move the map.
// ---------------------------------------------------------------------------

const CARET_MARGIN = 24;

function CaretInViewPlugin({ store }: { store: EditorStore }): null {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    let frame = 0;
    const follow = (): void => {
      const root = editor.getRootElement();
      const sel = window.getSelection();
      const area = root?.closest(".canvas-wrap")?.getBoundingClientRect();
      if (!root || !area || !sel?.focusNode || !root.contains(sel.focusNode)) return;
      const range = document.createRange();
      range.setStart(sel.focusNode, sel.focusOffset);
      let r = range.getBoundingClientRect();
      // An empty line has no text to measure: take the line itself.
      if (r.height === 0) {
        const at = sel.focusNode;
        const el = at.childNodes[sel.focusOffset] ?? at;
        r = (el instanceof Element && el.tagName !== "BR" ? el : el.parentElement ?? root).getBoundingClientRect();
      }
      const past = (lo: number, hi: number, min: number, max: number): number =>
        lo < min + CARET_MARGIN ? min + CARET_MARGIN - lo : hi > max - CARET_MARGIN ? max - CARET_MARGIN - hi : 0;
      const dx = past(r.left, r.left, area.left, area.right), dy = past(r.top, r.bottom, area.top, area.bottom);
      if (dx !== 0 || dy !== 0) store.panBy(dx, dy);
    };
    const later = (e: Event): void => {
      if (e instanceof KeyboardEvent && ["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
      cancelAnimationFrame(frame);
      // Two frames: Lexical has applied the key and the box has its new size.
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(follow); });
    };
    const off = editor.registerRootListener((root, prev) => {
      for (const type of ["keydown", "input"]) {
        prev?.removeEventListener(type, later);
        root?.addEventListener(type, later);
      }
    });
    return () => { cancelAnimationFrame(frame); off(); };
  }, [editor, store]);
  return null;
}

// ---------------------------------------------------------------------------
// Draft sync: seed content once, then mirror every change to the store.
// ---------------------------------------------------------------------------

function DraftSyncPlugin({ store, node }: { store: EditorStore; node: MindNode }): null {
  const [editor] = useLexicalComposerContext();
  const seeded = useRef(false);

  // Debug handle for driving the editor from the console / preview.
  useEffect(() => {
    (window as unknown as { __rnodeEditor?: LexicalEditor }).__rnodeEditor = editor;
    return () => {
      const w = window as unknown as { __rnodeEditor?: LexicalEditor };
      if (w.__rnodeEditor === editor) delete w.__rnodeEditor;
    };
  }, [editor]);

  // Update listener — lives in its OWN effect so it survives React
  // StrictMode's mount → cleanup → mount cycle (and any re-render): the
  // `seeded` guard in the seeding effect below would otherwise skip the
  // re-registration and the draft would never follow keystrokes.
  useEffect(() => {
    return editor.registerUpdateListener(({ editorState }) => {
      store.setEditingDraftRuns(editorStateToRuns(editorState));
    });
  }, [editor, store]);

  // Seeding — guarded so it only ever runs once per overlay instance.
  useEffect(() => {
    if (seeded.current) return;
    seeded.current = true;
    // Type/paste-to-edit hands us initial content that replaces the title.
    // Plain-to-runs used to flatten a pasted list into ONE unstyled run: the
    // whole block rendered as literal lines and the renderer never drew a
    // bullet. plainTextToRuns parses the same markers/indentation the HTML
    // path understands, so a Ctrl+V list lands as real list items.
    const pending = store.consumePendingInsert();
    const initial = pending !== null ? plainTextToRuns(pending) : nodeRuns(node.title, node.titleRuns);
    if (pending !== null) {
      // What the paste-to-edit seed produced: listItems > 0 means the overlay
      // AND the canvas will draw bullets; 0 means the markers never parsed.
      trace.applied("paste-to-edit", { chars: pending.length, runs: initial.length, listItems: initial.filter((r) => r.listIndent !== undefined).length });
    }
    setEditorRuns(editor, initial);
    store.setEditingDraftRuns(initial);
    const focusTimer = setTimeout(() => editor.focus(), 0);
    return () => clearTimeout(focusTimer);
  }, [editor, store, node]);

  return null;
}

// ---------------------------------------------------------------------------
// Paste sanitization: Word / Google Docs / Draw.io / web.
// ---------------------------------------------------------------------------

function PasteSanitizerPlugin({ onImage }: { onImage: (file: File) => void }): null {
  const [editor] = useLexicalComposerContext();
  const onImageRef = useRef(onImage);
  onImageRef.current = onImage;
  /**
   * Set by Ctrl+Shift+V, read by the paste handler on the event it triggers.
   *
   * The keystroke cannot do the work itself: the clipboard is only readable
   * from inside a paste event. So the shortcut records the INTENT and the
   * paste that follows honours it by taking text/plain and ignoring the HTML
   * it was given.
   */
  const plainNext = useRef(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "v") plainNext.current = true;
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    return editor.registerCommand(
      PASTE_COMMAND,
      (event) => {
        // PasteCommandType payload differs across Lexical versions; read the
        // clipboard defensively.
        const payload = (event ?? {}) as unknown as { clipboardData?: DataTransfer | null };
        if (!payload.clipboardData) return false;
        // A picture with no text (a screenshot, "Copy image" in a browser,
        // a file copied in Explorer) is not text to type: it goes to the
        // topic being edited, as Ctrl+V does when the topic is only selected.
        // Its HTML, if any, is just an <img> tag the sanitizer would drop,
        // so before this the picture vanished without a trace.
        const picture = firstImageFile(payload.clipboardData.files);
        if (picture && !payload.clipboardData.getData("text/plain").trim()) {
          event.preventDefault();
          plainNext.current = false;
          trace.applied("paste:overlay-image", { bytes: picture.size, mime: picture.type });
          onImageRef.current(picture);
          return true;
        }
        const wantsPlain = plainNext.current;
        plainNext.current = false;
        if (wantsPlain) {
          // Ctrl+Shift+V: the text, and nothing it was wearing. Bold, colours,
          // headings and list structure are all dropped — paragraph breaks are
          // kept, because those are the text, not its formatting.
          const text = payload.clipboardData.getData("text/plain");
          if (!text) return false;
          event.preventDefault();
          editor.update(() => {
            const lines = text.split(/\r?\n/);
            const paragraphs = runsToParagraphNodes(
              lines.map((line, i) => ({ text: (i > 0 ? "\n" : "") + line, paraGap: i > 0 }))
            );
            const sel = $getSelection();
            if (sel) sel.insertNodes(paragraphs);
            else $getRoot().append(...paragraphs);
          });
          return true;
        }
        const html = payload.clipboardData.getData("text/html");
        const text = payload.clipboardData.getData("text/plain");
        if (!html && !text) return false;
        event.preventDefault();
        // Plain-text-only paste (terminal, .txt, chat window) used to fall
        // back to Lexical's verbatim insertion: "- point" stayed a literal
        // dash in the title forever. Route it through the same run pipeline
        // so list markers become real list items — the canvas draws both
        // paste flavors from the same runs.
        let cleaned = "";
        let runs: TextRun[];
        if (html) {
          cleaned = sanitizeHtml(html);
          runs = htmlToRuns(cleaned);
        } else {
          runs = plainTextToRuns(text);
        }
        // The overlay paste result: listItems is what the renderer needs to
        // draw bullets. 0 here with a list-looking source points at the HTML
        // path (source tags), not at the plain-text marker parser. droppedTags
        // counts the elements sanitizeHtml REMOVES: if the source renders its
        // list as svg/img/iframe, the census shows it and the fix belongs in
        // the sanitizer, not in the paste handler.
        trace.applied("paste:overlay", {
          html: !!html,
          chars: text.length,
          runs: runs.length,
          listItems: runs.filter((r) => r.listIndent !== undefined).length,
          boldRuns: runs.filter((r) => r.bold).length,
          droppedTags: html ? JSON.stringify(htmlDropCensus(html)) : undefined,
          sanitizedHead: cleaned.slice(0, 160).replace(/\s+/g, " "),
        });
        editor.update(() => {
          // ALWAYS route through our run pipeline (not Lexical's DOM import):
          // $insertNodes converts HeadingNode to paragraph at a collapsed
          // selection, while plain paragraphs/lists survive — and our runs
          // carry heading size as inline font-size, paragraph gaps and list
          // indent, so the canvas renders the exact pasted structure.
          const paragraphs = runsToParagraphNodes(runs);
          const root = $getRoot();
          const sel = $getSelection();
          // One block goes in at the caret, as pasting a phrase should.
          //
          // Several blocks are APPENDED instead, because insertNodes drops
          // element nodes it cannot merge into the current block: pasting a
          // paragraph, a heading and a bullet list produced the paragraph and
          // the heading and silently lost the list. Landing structured content
          // at the end is a small surprise; losing half of it is not.
          if (paragraphs.length === 1 && sel) {
            sel.insertNodes(paragraphs);
          } else if (root.getTextContent().trim() === "") {
            root.clear();
            root.append(...paragraphs);
          } else {
            root.append(...paragraphs);
          }
        });
        return true;
      },
      COMMAND_PRIORITY_HIGH
    );
  }, [editor]);

  return null;
}

// ---------------------------------------------------------------------------
// Mini formatting toolbar (B / I / color) — stays inside the overlay.
// ---------------------------------------------------------------------------

function Toolbar(): JSX.Element {
  const [editor] = useLexicalComposerContext();
  return (
    <div className="topic-rich-toolbar" onMouseDown={(e) => e.preventDefault()} onPointerDown={(e) => e.stopPropagation()}>
      <button
        type="button"
        title="Bold (Ctrl+B)"
        onMouseDown={(e) => {
          e.preventDefault();
          editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold");
        }}
      >
        <b>B</b>
      </button>
      <button
        type="button"
        title="Italic (Ctrl+I)"
        onMouseDown={(e) => {
          e.preventDefault();
          editor.dispatchCommand(FORMAT_TEXT_COMMAND, "italic");
        }}
      >
        <i>I</i>
      </button>
      <button
        type="button"
        title="Underline (Ctrl+U)"
        onMouseDown={(e) => {
          e.preventDefault();
          editor.dispatchCommand(FORMAT_TEXT_COMMAND, "underline");
        }}
      >
        <u>U</u>
      </button>
      <input
        type="color"
        title="Text color"
        defaultValue="#d43a3a"
        onMouseDown={(e) => e.preventDefault()}
        onChange={(e) => applyTextColor(editor, e.target.value)}
      />
      <button
        type="button"
        title="Clear color"
        onMouseDown={(e) => {
          e.preventDefault();
          applyTextColor(editor, null);
        }}
      >
        <span style={{ textDecoration: "line-through" }}>A</span>
      </button>
    </div>
  );
}

/** Size handle and colour wheel round the selected text. */
function SelectionTools({ base, textColor }: { base: number; textColor: string }): JSX.Element {
  const [editor] = useLexicalComposerContext();
  return <TextTools editor={editor} base={base} textColor={textColor} />;
}

// Re-export the run type so callers stay type-safe.
export type { TextRun };
