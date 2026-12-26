import { useEffect, useRef, useState } from "react";
import { useStore } from "../editor/context";
import type { ArrowHead, ConnectorStyle, Group, GroupShape, Relationship, Style, Summary, TaskStatus, Priority, TopicShape } from "../core/types";
import { relHeads, relWidth } from "../layout/relationship";
import { BRANCH_STROKE, DEFAULT_GROUP_BORDER_WIDTH, DEFAULT_NODE_BORDER_WIDTH, GROUP_SHAPES } from "../core/types";
import { DIAGRAM_SHAPES } from "../core/diagramShapes";
import { BorderPicker } from "./BorderPicker";
import { THEMES } from "../render/theme";
import { makeOp, type Op } from "../core/ops";
import { runExportNodeImage } from "../editor/exportBridge";
import { plainToRuns } from "../core/text";
import { chartSlotNote } from "../core/chartNotes";
import { MASONRY_COL_W } from "../layout/masonry";
import { CHART_CELL_W, GALLERY_ASPECT, GALLERY_CELL_W, GALLERY_COLS, MAX_IMAGE_W } from "../layout/measure";
import { InkControls } from "./InkControls";
import { freeformOwner, isBarePicture, isFreeTransform } from "../core/freeform";
import { ColorControls, ColorSwatch } from "./ColorControls";
import { DIAGRAM_PALETTE } from "../core/paint";
const HEADS: ArrowHead[] = ["none", "triangle", "open", "diamond", "circle"];

const SHAPES: TopicShape[] = ["rounded", "rect", "capsule", "circle", "diamond", "hexagon", ...DIAGRAM_SHAPES, "underline", "none"];
const STATUSES: TaskStatus[] = ["not-started", "in-progress", "blocked", "completed", "cancelled"];
const PRIORITIES: Priority[] = ["none", "low", "medium", "high", "urgent"];
/** Cell shapes offered for a gallery grid, as width ÷ height. */
const CELL_SHAPES: [string, number][] = [
  ["square", 1],
  ["landscape 4:3", 4 / 3],
  ["portrait 3:4", 3 / 4],
  ["wide 16:9", 16 / 9],
  ["tall 2:3", 2 / 3],
];

const STRUCTURES = ["mindmap", "logic", "tree", "org", "timeline", "fishbone", "matrix", "treetable", "freeform"] as const;

/** Outline thicknesses offered for a topic, in world units. */
const NODE_BORDER_WIDTHS = [1, 2, 3, 4, 6];

/** Boundary thicknesses offered for a group, in screen px. The second one is
 *  DEFAULT_GROUP_BORDER_WIDTH — the look a group has before anyone picks. */
const GROUP_WIDTHS = [1, DEFAULT_GROUP_BORDER_WIDTH, 2.5, 4, 6];

export function Inspector(): JSX.Element {
  const store = useStore();
  const node = store.selectionNode;
  const [title, setTitle] = useState(node?.title ?? "");
  const [notes, setNotes] = useState(node?.notes ?? "");

  // Sync when the selection changes OR the same node's title/notes change
  // from elsewhere (canvas editing, undo/redo, Tab defaults). While the user
  // types here, node.title is untouched, so this does not fight the input.
  useEffect(() => {
    setTitle(node?.title ?? "");
    setNotes(node?.notes ?? "");
  }, [node?.id, node?.title, node?.notes]); // eslint-disable-line react-hooks/exhaustive-deps

  const snap = store.getSnapshot();
  const rel = snap.relSel ? store.sheet.relationships.find((r) => r.id === snap.relSel) : undefined;
  const grp = snap.groupSel ? store.sheet.boundaries.find((g) => g.id === snap.groupSel) : undefined;
  const sum = snap.summarySel ? store.sheet.summaries.find((s) => s.id === snap.summarySel) : undefined;

  if (!node && (rel || grp || sum)) {
    return (
      <aside className="inspector">
        {rel && <RelationshipSection rel={rel} />}
        {grp && <GroupSection grp={grp} />}
        {sum && <SummarySection sum={sum} />}
        <SheetControls />
      </aside>
    );
  }

  if (!node) {
    return (
      <aside className="inspector">
        <div className="inspector-empty">
          <p>Select a topic to edit its style, task and notes.</p>
          <p className="muted">Double-click the canvas to create a floating topic.</p>
        </div>
        <SheetControls />
      </aside>
    );
  }

  return (
    <aside className="inspector">
      <div className="inspector-section">
        <div className="inspector-label">Topic</div>
        <input
          className="inspector-title"
          value={title}
          data-help="Topic title"
          data-help-more={node.style.gallery ? "The title stays above the grid. Rename it here — double-clicking the topic cannot open an editor, because its body is pictures." : "Double-click the topic to edit it in place; it is also editable here."}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => { if (title !== node.title) store.execOps([makeOp<Op & { type: "setTitle" }>("setTitle", { id: node.id, title, prev: node.title, titleRuns: plainToRuns(title), prevRuns: node.titleRuns })]); }}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        />
        <div className="inspector-actions">
          <button className="btn small" onClick={() => store.createChild()}>+ Child</button>
          <button className="btn small" onClick={() => store.createSibling()}>+ Sibling</button>
          <button className="btn small" onClick={() => store.promote()}>↑ Promote</button>
          <button className="btn small" onClick={() => store.demote()}>↓ Demote</button>
          <button className="btn small" onClick={() => store.duplicateTopic()}>⧉ Duplicate</button>
          <button className="btn small danger" onClick={() => store.deleteNodes([node.id])}>Delete</button>
          <button className="btn small" onClick={() => store.beginRelationship(node.id)}>⇄ Link…</button>
          <button className="btn small" onClick={() => store.createGroupFromSelection()}>❐ Group</button>
          {snap.selection.length >= 2 && (
            <button className="btn small" onClick={() => store.createSummaryFromSelection()}>❨ Summary</button>
          )}
          <button className="btn small" onClick={() => store.toggleCollapsed(node.id)}>
            {node.collapsed ? "Expand" : "Collapse"}
          </button>
        </div>
        {node.type === "main" && (
          <label className="field branch-free-position">
            <span>Free positioning branch</span>
            <input
              type="checkbox"
              checked={node.position.manual}
              onChange={(e) => store.setBranchFreePosition(node.id, e.target.checked)}
            />
          </label>
        )}
      </div>

      <div className="inspector-section">
        <div className="inspector-label">Style</div>
        {node.style.freeform && <>
          <p className="muted">Double-click inside to add text. Drag topics, text or images into this canvas.</p>
          <button className="btn small" title="Ask any AI chat for a draw.io diagram and import it here" onClick={() => store.openAiDiagram(node.id)}>✦ Diagram from AI…</button>
          <div className="field"><span>Canvas width</span><input type="number" min={240} max={6000} value={node.style.width ?? 720} onChange={(e) => store.setNodeStyle(node.id, { width: Math.max(240, Math.min(6000, Number(e.target.value) || 720)) })} /></div>
          <div className="field"><span>Canvas height</span><input type="number" min={160} max={6000} value={node.style.height ?? 480} onChange={(e) => store.setNodeStyle(node.id, { height: Math.max(160, Math.min(6000, Number(e.target.value) || 480)) })} /></div>
          <InkControls canvasId={node.id} />
        </>}
        {!node.style.freeform && store.canInk(node.id) && <InkControls canvasId={node.id} />}
        {node.style.code ? (
          <p className="muted">
            Code topic — view only: colours and style come from the theme and cannot be edited.
          </p>
        ) : (
          <>
            <div className="field">
              <span>Font</span>
              <select
                value={node.style.fontFamily ?? ""}
                onChange={(e) => store.setNodeStyle(node.id, { fontFamily: e.target.value || undefined })}
              >
                <option value="">System UI</option>
                <option value="Arial, Helvetica, sans-serif">Arial / Sans</option>
                <option value="Georgia, 'Times New Roman', serif">Georgia / Serif</option>
                <option value="'Cascadia Code', Consolas, monospace">Monospace</option>
                <option value="Impact, 'Arial Black', sans-serif">Impact / Display</option>
                <option value="'Comic Sans MS', cursive, sans-serif">Casual</option>
              </select>
            </div>
            <div className="field">
              <span>Font size</span>
              <input type="number" min={2} value={node.style.fontSize ?? 14} onChange={(e) => store.setNodeStyle(node.id, { fontSize: Number(e.target.value) || 14 })} />
              <select
                value={node.style.fontWeight ?? 400}
                onChange={(e) => store.setNodeStyle(node.id, { fontWeight: Number(e.target.value) })}
                title="Font weight"
              >
                <option value={300}>Light</option>
                <option value={400}>Regular</option>
                <option value={500}>Medium</option>
                <option value={600}>Semibold</option>
                <option value={700}>Bold</option>
                <option value={900}>Black</option>
              </select>
            </div>
            <div className="field">
              <span>Format</span>
              <div className="arrange-row" role="group" aria-label="Text format">
                <button
                  className={`btn small${(node.style.fontWeight ?? 400) >= 600 ? " active" : ""}`}
                  title="Bold"
                  onClick={() => store.setNodeStyle(node.id, { fontWeight: (node.style.fontWeight ?? 400) >= 600 ? 400 : 700 })}
                >
                  <b>B</b>
                </button>
                <button
                  className={`btn small${node.style.italic ? " active" : ""}`}
                  title="Italic"
                  onClick={() => store.setNodeStyle(node.id, { italic: node.style.italic ? undefined : true })}
                >
                  <i>I</i>
                </button>
                <button
                  className={`btn small${node.style.underline ? " active" : ""}`}
                  title="Underline"
                  onClick={() => store.setNodeStyle(node.id, { underline: node.style.underline ? undefined : true })}
                >
                  <u>U</u>
                </button>
                <button
                  className={`btn small${node.style.strikethrough ? " active" : ""}`}
                  title="Strikethrough"
                  onClick={() => store.setNodeStyle(node.id, { strikethrough: node.style.strikethrough ? undefined : true })}
                >
                  <s>S</s>
                </button>
              </div>
            </div>
            <div className="field">
              <span>Align</span>
              <div className="arrange-row" role="group" aria-label="Text align">
                {(["left", "center"] as const).map((a) => (
                  <button
                    key={a}
                    className={`btn small${(node.style.align ?? "center") === a ? " active" : ""}`}
                    title={`Align ${a}`}
                    onClick={() => store.setNodeStyle(node.id, { align: a })}
                  >
                    {a === "left" ? "⇤ Left" : "↔ Center"}
                  </button>
                ))}
              </div>
            </div>
            <div className="field">
              <span>Node width</span>
              <input
                type="range"
                min={90}
                max={node.style.freeform ? 6000 : 640}
                step={5}
                value={node.style.width ?? 280}
                onChange={(e) => store.setNodeStyle(node.id, { width: Number(e.target.value) })}
                title="Fixed node width — the text re-wraps and the height follows"
              />
              <span className="muted">{node.style.width ? `${node.style.width}px` : "auto"}</span>
              <button className="btn small" title="Fit the box to the text again" disabled={!!node.style.freeform} onClick={() => store.setNodeStyle(node.id, { width: undefined, height: undefined })}>
                Auto
              </button>
            </div>
            {(node.style.image ?? node.style.imageBottom ?? node.style.imageLeft ?? node.style.imageRight) && (() => {
              // imageWidth is shared by every slot: any present picture drives it.
              const imgId = node.style.image ?? node.style.imageBottom ?? node.style.imageLeft ?? node.style.imageRight;
              const att = store.sheet.attachments.find((a) => a.id === imgId);
              if (!att) return null;
              const natural = Math.min(att.w, MAX_IMAGE_W);
              const value = node.style.imageWidth ?? natural;
              const imgH = Math.round((value * att.h) / att.w);
              return (
                <div className="field">
                  <span>Image size</span>
                  <input
                    type="range"
                    min={48}
                    max={640}
                    step={5}
                    value={value}
                    onChange={(e) => store.setImageResizeDraft(node.id, Number(e.target.value))}
                    onPointerUp={() => store.commitImageResize()}
                    onKeyUp={() => store.commitImageResize()}
                    onBlur={() => store.commitImageResize()}
                    title="Display width — the height keeps the aspect ratio; one undo undoes the whole drag"
                  />
                  <span className="muted">
                    {value}×{imgH}px
                  </span>
                  <button
                    className="btn small"
                    title="Back to the natural display size"
                    onClick={() => store.resetImageWidth(node.id)}
                  >
                    Natural
                  </button>
                </div>
              );
            })()}
            <div className="field">
              <span>Bold</span>
              <input type="checkbox" checked={(node.style.fontWeight ?? 400) >= 600} onChange={(e) => store.setNodeStyle(node.id, { fontWeight: e.target.checked ? 600 : 400 })} />
            </div>
            <div className="field">
              <span>Shape</span>
              <select value={node.style.shape ?? "rounded"} onChange={(e) => store.setNodeStyle(node.id, { shape: e.target.value as TopicShape })}>
                {SHAPES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            {freeformOwner(store.sheet, node.id) && !node.style.freeform && (() => {
              const ids = snap.selection.includes(node.id) ? snap.selection : [node.id];
              const g = store.itemGeometry(node.id);
              return <>
                {g && (
                  <div className="field geometry-fields" title="Position from the canvas's top-left corner, and size, in pixels">
                    <span>Position</span>
                    <GeometryInput label="X" value={g.x} onCommit={(v) => store.setItemGeometry(node.id, { x: v })} />
                    <GeometryInput label="Y" value={g.y} onCommit={(v) => store.setItemGeometry(node.id, { y: v })} />
                  </div>
                )}
                {g && (
                  <div className="field geometry-fields">
                    <span>Size</span>
                    <GeometryInput label="W" value={g.w} onCommit={(v) => store.setItemGeometry(node.id, { w: v })} />
                    <GeometryInput label="H" value={g.h} onCommit={(v) => store.setItemGeometry(node.id, { h: v })} />
                  </div>
                )}
                <div className="field">
                  <span>Label</span>
                  <select
                    value={node.style.titleAt ?? "center"}
                    title="Where the label sits in the box. Top/bottom labels are renamed in the Topic field above."
                    onChange={(e) => store.setSelectionStyle({ titleAt: e.target.value === "center" ? undefined : (e.target.value as "top" | "bottom") }, ids)}
                  >
                    <option value="center">centre</option>
                    <option value="top">top</option>
                    <option value="bottom">bottom</option>
                  </select>
                </div>
                <div className="field">
                  <span>Frame</span>
                  <input
                    type="checkbox"
                    checked={!!node.style.frame}
                    title="A visual box behind other items: it holds nothing, and clicks inside it reach the canvas"
                    onChange={(e) => store.setSelectionStyle((n) => (e.target.checked ? { frame: true, titleAt: n.style.titleAt ?? "top" } : { frame: undefined }), ids)}
                  />
                </div>
                <div className="field">
                  <span>Free transform</span>
                  <input
                    type="checkbox"
                    checked={isFreeTransform(store.sheet, node)}
                    title="Photoshop-style free transform: corner handles scale text, edge handles stretch X/Y, top handle rotates"
                    onChange={(e) => store.setSelectionStyle({ freeTransform: e.target.checked }, ids)}
                  />
                </div>
                <div className="field">
                  <span>Rotation</span>
                  <input
                    type="number"
                    min={-360}
                    max={360}
                    value={node.style.rotation ?? 0}
                    onChange={(e) => {
                      const v = ((Math.round(Number(e.target.value) || 0) % 360) + 360) % 360;
                      store.setSelectionStyle({ rotation: v === 0 ? undefined : v }, ids);
                    }}
                  />
                  <span className="muted">°</span>
                  {!!node.style.rotation && (
                    <button className="btn small" onClick={() => store.setSelectionStyle({ rotation: undefined }, ids)}>Reset</button>
                  )}
                </div>
                {isFreeTransform(store.sheet, node) && !isBarePicture(node) && (
                  <div className="field geometry-fields" title="Text stretch X / Y in percent">
                    <span>Stretch</span>
                    <GeometryInput
                      label="X%"
                      value={Math.round((node.style.textScaleX ?? 1) * 100)}
                      onCommit={(v) => {
                        const s = Math.max(0.05, Math.round(v) / 100);
                        store.setSelectionStyle({ textScaleX: s === 1 ? undefined : s }, ids);
                      }}
                    />
                    <GeometryInput
                      label="Y%"
                      value={Math.round((node.style.textScaleY ?? 1) * 100)}
                      onCommit={(v) => {
                        const s = Math.max(0.05, Math.round(v) / 100);
                        store.setSelectionStyle({ textScaleY: s === 1 ? undefined : s }, ids);
                      }}
                    />
                  </div>
                )}
              </>;
            })()}
          </>
        )}
      </div>

      {!node.style.code && (!node.style.freeform || node.style.container) && (
        <ColorControls node={node} ids={snap.selection.includes(node.id) ? snap.selection : [node.id]} />
      )}

      {freeformOwner(store.sheet, node.id) && !node.style.chartNote && (
        <div className="inspector-section">
          <div className="inspector-label" data-help="Arrange" data-help-more="Align and distribute act on the selected items of this canvas; Front/Back change which item is drawn on top.">Arrange</div>
          {snap.selection.length >= 2 && (
            <div className="arrange-row" role="group" aria-label="Align">
              {([
                ["left", "⇤", "Align left edges"], ["center", "↔", "Align centres horizontally"], ["right", "⇥", "Align right edges"],
                ["top", "⤒", "Align top edges"], ["middle", "↕", "Align centres vertically"], ["bottom", "⤓", "Align bottom edges"],
              ] as const).map(([edge, icon, title]) => (
                <button key={edge} className="btn small" title={title} aria-label={title} onClick={() => store.alignSelection(edge)}>{icon}</button>
              ))}
            </div>
          )}
          {snap.selection.length >= 3 && (
            <div className="arrange-row" role="group" aria-label="Distribute">
              <button className="btn small" title="Equal horizontal gaps" onClick={() => store.distributeSelection("h")}>Distribute ↔</button>
              <button className="btn small" title="Equal vertical gaps" onClick={() => store.distributeSelection("v")}>Distribute ↕</button>
            </div>
          )}
          <div className="arrange-row">
            <button className="btn small" title="Draw in front of the other items" onClick={() => store.reorderSelection("front")}>To front</button>
            <button className="btn small" title="Draw behind the other items" onClick={() => store.reorderSelection("back")}>To back</button>
          </div>
        </div>
      )}

      {!node.style.code && !node.style.freeform && (
        <div className="inspector-section">
          <div
            className="inspector-label"
            data-help="Outline"
            data-help-more="Line style, thickness and colour of the topic's border. Applies to every selected topic; the branch swatch follows the theme."
          >
            Outline
          </div>
          <NodeBorderPicker style={node.style} ids={snap.selection.includes(node.id) ? snap.selection : [node.id]} />
        </div>
      )}

      <GallerySection nodeId={node.id} />

      <div className="inspector-section">
        <div className="inspector-label">Task</div>
        <div className="field">
          <span>Status</span>
          <select value={node.task?.status ?? "not-started"} onChange={(e) => store.setTask(node.id, { status: e.target.value as TaskStatus })}>
            {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div className="field">
          <span>Priority</span>
          <select value={node.task?.priority ?? "none"} onChange={(e) => store.setTask(node.id, { priority: e.target.value as Priority })}>
            {PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </div>
        <div className="field">
          <span>Progress</span>
          <input type="range" min={0} max={100} step={5} value={node.task?.progress ?? 0} onChange={(e) => store.setTask(node.id, { progress: Number(e.target.value), status: Number(e.target.value) >= 100 ? "completed" : (node.task?.status ?? "not-started") })} />
          <span className="muted">{node.task?.progress ?? 0}%</span>
        </div>
        <div className="field">
          <span>Assignee</span>
          <input value={node.task?.assignee ?? ""} placeholder="—" onChange={(e) => store.setTask(node.id, { assignee: e.target.value })} />
        </div>
      </div>

      <div className="inspector-section">
        <div className="inspector-label">Notes</div>
        <textarea
          className="notes-input"
          placeholder="Rich notes land in Phase 4; plain text for now…"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          onBlur={() => { if (notes !== node.notes) store.execOps([makeOp<Op & { type: "setNotes" }>("setNotes", { id: node.id, notes, prev: node.notes })]); }}
        />
      </div>

      <SheetControls />
    </aside>
  );
}

/** The outline picker bound to topics: shared by the Inspector and the
 *  right-click menu so both write the same fields the same way. */
export function NodeBorderPicker({ style, ids }: { style: Style; ids: string[] }): JSX.Element {
  const store = useStore();
  const custom = style.stroke !== undefined || style.borderWidth !== undefined || style.borderStyle !== undefined;
  return (
    <BorderPicker
      value={{ color: style.stroke, width: style.borderWidth, style: style.borderStyle }}
      // With no outline of its own a topic wears the theme hairline: 1px solid.
      defaultWidth={custom ? DEFAULT_NODE_BORDER_WIDTH : 1}
      defaultStyle="solid"
      widths={NODE_BORDER_WIDTHS}
      branchToken={BRANCH_STROKE}
      onChange={(p) => store.setSelectionBorder({
        ...("color" in p ? { stroke: p.color } : {}),
        ...("width" in p ? { borderWidth: p.width } : {}),
        ...("style" in p ? { borderStyle: p.style } : {}),
      }, ids)}
      onReset={() => store.resetSelectionBorder(ids)}
    />
  );
}

function SheetControls(): JSX.Element {
  const store = useStore();
  const sheet = store.sheet;
  const [title, setTitle] = useState(sheet.title);

  useEffect(() => setTitle(sheet.title), [sheet.title]);

  return (
    <div className="inspector-section">
      <div className="inspector-label" data-help="Sheet" data-help-more="The current map's settings: its name and the layout algorithm used to arrange topics.">Sheet</div>
      <input
        className="inspector-title"
        data-help="Sheet title"
        data-help-more="The name of this map (a document can hold several maps)."
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onBlur={() => { if (title !== sheet.title) store.setSheetTitle(title); }}
      />
      {sheet.structure.structureType === "diagram" ? (
        // A diagram is its own kind of document (chosen at New), not one of
        // a mind map's layouts: there is nothing to switch to or from here.
        <div className="field">
          <span data-help="Type" data-help-more="A draw.io-style diagram: shapes on pages. The type is chosen when the document is created.">Type</span>
          <span className="muted">Diagram</span>
        </div>
      ) : (
        <div className="field">
          <span data-help="Structure" data-help-more="The layout algorithm: mindmap (radial), logic, tree, org, timeline, fishbone, matrix, treetable or freeform (manual).">Structure</span>
          <select value={sheet.structure.structureType} onChange={(e) => store.setStructure({ structureType: e.target.value as typeof STRUCTURES[number] })}>
            {STRUCTURES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
      )}
      <div className="field">
        <span data-help="Orientation" data-help-more="Whether the map grows horizontally or vertically. Not available for mindmap/freeform.">Orientation</span>
        <select value={sheet.structure.orientation} onChange={(e) => store.setStructure({ orientation: e.target.value as "horizontal" | "vertical" })} disabled={sheet.structure.structureType === "mindmap" || sheet.structure.structureType === "freeform"}>
          <option value="horizontal">Horizontal</option>
          <option value="vertical">Vertical</option>
        </select>
      </div>
      <div className="muted count" data-help="Visible topics" data-help-more="How many topics the map contains (hidden/collapsed subtrees excluded).">Visible topics: {store.doc.visibleNodeCount}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Gallery (T25)
// ---------------------------------------------------------------------------

/**
 * The cells of a gallery topic: their order, their size, and their captions.
 *
 * Captions are edited HERE and nowhere else, and that is the design rather
 * than a limitation. Editing them on the canvas would mean a Lexical overlay
 * over the caption, which is a second renderer over the same text and drags
 * the whole editor-canvas parity contract (AGENT_GUIDE §3) along with it — for
 * a label that is one short line at a fixed size. Kept in this panel, a
 * caption is a plain string the canvas draws and nothing has to agree with
 * anything.
 *
 * There are no thumbnails on purpose: the pictures are already on the canvas
 * a few centimetres away, and rendering them again here would mean object URLs
 * per row, with their revocation, for a second view of the same thing.
 */
function GallerySection({ nodeId }: { nodeId: string }): JSX.Element {
  const store = useStore();
  const node = store.selectionNode;
  const fileRef = useRef<HTMLInputElement | null>(null);
  // One caption field per cell, keyed by cell index — a click on a caption on
  // the canvas asks for exactly one of these by index (see GalleryRow).
  const captionRefs = useRef<(HTMLInputElement | null)[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");

  // The canvas dispatches this when a caption band is clicked: focus the
  // matching field here, with the text selected so typing replaces it.
  useEffect(() => {
    const onCaptionFocus = (e: Event): void => {
      const detail = (e as CustomEvent<{ nodeId: string; index: number }>).detail;
      if (detail.nodeId !== nodeId) return;
      const el = captionRefs.current[detail.index];
      if (!el) return;
      el.focus();
      el.select();
    };
    window.addEventListener("r-node:focus-gallery-caption", onCaptionFocus);
    return () => window.removeEventListener("r-node:focus-gallery-caption", onCaptionFocus);
  }, [nodeId]);

  const gallery = node?.style.gallery;
  const items = gallery?.items ?? [];
  const chart = !!gallery?.chart;
  const masonry = !!gallery?.masonry;
  const shape = chart ? store.chartShape(nodeId) : null;
  const gallerySel = store.getSnapshot().gallerySel;
  // The slot's note is a floating topic of its own, open while its slot is
  // selected. Showing its width here is what lets a note be resized from the
  // same place the slot is edited, without first finding the note on canvas.
  const slotNote = chart && gallerySel?.nodeId === nodeId ? chartSlotNote(store.sheet, nodeId, gallerySel.index) : null;
  const filled = chart ? items.filter((it) => it.id).length : items.length;
  const defaultCellW = chart ? CHART_CELL_W : masonry ? MASONRY_COL_W : GALLERY_CELL_W;
  // The cell selected on the canvas, so its row here says so: the ring out
  // there and the row in here are one selection seen twice, and a user who
  // clicked a picture should not have to count cells to find its caption.
  const sel = store.getSnapshot().gallerySel;

  const pick = async (list: FileList | null): Promise<void> => {
    if (!list || list.length === 0) return;
    setBusy(true);
    setNote("");
    const res = await store.addGalleryImageFiles(nodeId, Array.from(list));
    setBusy(false);
    // Say why, every time, rather than dropping a file silently (§4bis).
    if (res.failed > 0) setNote(`${res.added} added, ${res.failed} refused${res.reason ? ` — ${res.reason}` : ""}`);
    else if (res.added > 0) setNote(`${res.added} image${res.added === 1 ? "" : "s"} added`);
  };

  return (
    <div className="inspector-section">
      <div
        className="inspector-label"
        data-help={chart ? "Chart" : "Gallery"}
        data-help-more={
          chart
            ? "A board of slots, each with a title under it. Select a slot and paste (Ctrl+V) or drop a picture into it; drag a picture onto another slot to swap them. Grow it with + row / + column."
            : masonry ? "Four equal columns with no space between the pictures. Drag a picture to move it, drag an edge or corner to resize it (widths snap to whole columns, Shift keeps its shape). Double-click a picture to undo its crop."
            : "Fills the topic with a grid of captioned pictures — a tier-list row, a mood board, a cast list. The title stays above the grid."
        }
      >
        {chart ? "Chart" : "Gallery"}
      </div>

      {shape && (
        <div className="field">
          <span>Size</span>
          <span className="muted">{shape.cols} × {shape.rows}</span>
          <button className="btn tiny" title="Add a row at the bottom" onClick={() => store.resizeChart(nodeId, 1, 0)}>+ row</button>
          <button className="btn tiny" title="Add a column on the right" onClick={() => store.resizeChart(nodeId, 0, 1)}>+ col</button>
          <button className="btn tiny" title="Remove the bottom row" disabled={shape.rows <= 1} onClick={() => store.resizeChart(nodeId, -1, 0)}>− row</button>
          <button className="btn tiny" title="Remove the right column" disabled={shape.cols <= 1} onClick={() => store.resizeChart(nodeId, 0, -1)}>− col</button>
        </div>
      )}

      {gallery && !chart && (
        <div className="field">
          <span>Layout</span>
          <select
            value={masonry ? "seamless" : "grid"}
            onChange={(e) => store.setGalleryMasonry(nodeId, e.target.value === "seamless")}
            title="Grid: equal cells with captions. Seamless: four columns, no gaps, each picture in its own shape"
          >
            <option value="grid">Grid</option>
            <option value="seamless">Seamless, 4 columns</option>
          </select>
        </div>
      )}

      {slotNote && (
        <div className="field">
          <span>Note width</span>
          <input
            type="range"
            min={90}
            max={640}
            step={5}
            value={slotNote.style.width ?? 280}
            onChange={(e) => store.setNodeStyle(slotNote.id, { width: Number(e.target.value) })}
            title="Fixed width of this box's note — the text re-wraps and the height follows"
          />
          <span className="muted">{slotNote.style.width ? `${slotNote.style.width}px` : "auto"}</span>
          <button
            className="btn small"
            title="Fit the note to its text again"
            onClick={() => store.setNodeStyle(slotNote.id, { width: undefined })}
          >
            Auto
          </button>
        </div>
      )}

      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp,image/avif"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          void pick(e.target.files);
          e.target.value = ""; // so re-picking the same file fires again
        }}
      />

      <div className="field">
        <button className="btn small" disabled={busy} onClick={() => fileRef.current?.click()}>
          {busy ? "Adding…" : filled > 0 ? "Add more images…" : "Add images…"}
        </button>
        {items.length > 0 && <span className="muted">{chart ? `${filled} of ${items.length} slots filled` : `${items.length} in the grid`}</span>}
      </div>
      {note && <p className="muted">{note}</p>}

      {items.length === 0 ? (
        <p className="muted">{masonry ? "No pictures yet. Add some here, or drop files onto the gallery." : "No pictures yet. Added images fill the body of the topic as a grid, each captioned with its file name."}</p>
      ) : (
        <>
          <div className="field">
            <span>{masonry ? "Column width" : "Cell size"}</span>
            <input
              type="range"
              min={masonry ? 60 : 24}
              max={masonry ? 400 : 200}
              step={4}
              value={gallery?.cellW ?? defaultCellW}
              onChange={(e) => store.setGalleryLayout(nodeId, { cellW: Number(e.target.value) })}
              title={masonry ? "Width of each of the four columns; the pictures scale with it" : chart ? "Side of one slot — each picture is shown whole inside it" : "Side of one cell — the pictures are cropped square to fill it"}
            />
            <span className="muted">{gallery?.cellW ?? defaultCellW}px</span>
          </div>
          {masonry && sel?.nodeId === nodeId && (
            <div className="field">
              <span>Picture</span>
              <button className="btn small" disabled={items[sel.index]?.tall === undefined} onClick={() => store.resetGalleryTile(nodeId, sel.index)} title="Show the selected picture uncropped again (or double-click it)">
                Original shape
              </button>
            </div>
          )}
          {!masonry && <div className="field">
            <span>Cell shape</span>
            <select
              value={String(gallery?.aspect ?? GALLERY_ASPECT)}
              onChange={(e) => store.setGalleryLayout(nodeId, { aspect: Number(e.target.value) })}
              title="Every cell takes this shape; the pictures are cropped to their centre to fill it"
            >
              {CELL_SHAPES.map(([label, value]) => (
                <option key={label} value={String(value)}>
                  {label}
                </option>
              ))}
            </select>
          </div>}
          {!chart && !masonry && <div className="field">
            <span>Columns</span>
            <input
              type="number"
              min={0}
              max={40}
              value={gallery?.cols ?? GALLERY_COLS}
              onChange={(e) => {
                const v = Number(e.target.value);
                store.setGalleryLayout(nodeId, { cols: v > 0 ? Math.floor(v) : undefined });
              }}
              title="Cells per row before wrapping — empty uses the default of 5"
            />
            <span className="muted">{gallery?.cols ? "fixed" : `${GALLERY_COLS} default`}</span>
          </div>}
          <div className="field">
            <span>Captions</span>
            <button
              className="btn small"
              onClick={() => {
                const n = store.resetGalleryCaptions(nodeId);
                setNote(n === 0 ? "captions already match the file names" : `${n} caption${n === 1 ? "" : "s"} reset`);
              }}
              title="Put every caption back to its picture's file name, in one undoable step"
            >
              Use file names
            </button>
            <span className="muted">one undo step</span>
          </div>
          <div className="field">
            <span>Download</span>
            <button className="btn small" onClick={() => runExportNodeImage(nodeId, "image/png")} title="This grid alone, as a PNG at 2x — no page chrome, no neighbouring topics">
              PNG
            </button>
            <button className="btn small" onClick={() => runExportNodeImage(nodeId, "image/jpeg")} title="This grid alone, as a JPEG at 2x on the page background">
              JPEG
            </button>
          </div>

          <ul className="gallery-list">
            {items.map((item, i) => (
              <GalleryRow
                key={`${item.id}-${i}`}
                nodeId={nodeId}
                index={i}
                last={i === items.length - 1}
                caption={item.caption ?? ""}
                name={store.sheet.attachments.find((a) => a.id === item.id)?.name ?? (item.id ? item.id.slice(0, 8) : `slot ${i + 1} — empty`)}
                selected={sel?.nodeId === nodeId && sel.index === i}
                inputRef={(el) => {
                  captionRefs.current[i] = el;
                }}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** One cell's row: its caption, its place in the order, and its removal. */
function GalleryRow({
  nodeId,
  index,
  last,
  caption,
  name,
  selected,
  inputRef,
}: {
  nodeId: string;
  index: number;
  last: boolean;
  caption: string;
  name: string;
  /** This cell is the one selected on the canvas (T25). */
  selected?: boolean;
  /** Receives the caption input element, so GallerySection can focus it by index. */
  inputRef?: (el: HTMLInputElement | null) => void;
}): JSX.Element {
  const store = useStore();
  const [text, setText] = useState(caption);
  // Follow the document when it changes under us (undo, reorder), but never
  // while the field is being typed into — the commit is on blur/Enter, so
  // node state and this state only meet at those points.
  useEffect(() => setText(caption), [caption, index]);

  const commit = (): void => {
    if (text.trim() !== caption) store.setGalleryCaption(nodeId, index, text);
  };

  return (
    <li className={selected ? "gallery-row selected" : "gallery-row"}>
      <span className="gallery-row-name" title={name}>
        {name}
      </span>
      <input
        ref={inputRef}
        className="gallery-row-caption"
        type="text"
        value={text}
        placeholder="caption"
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") setText(caption);
        }}
      />
      <button className="btn tiny" title="Move earlier" disabled={index === 0} onClick={() => store.moveGalleryItem(nodeId, index, index - 1)}>
        ↑
      </button>
      <button className="btn tiny" title="Move later" disabled={last} onClick={() => store.moveGalleryItem(nodeId, index, index + 1)}>
        ↓
      </button>
      <button className="btn tiny" title="Remove from the grid (the picture itself is kept)" onClick={() => store.removeGalleryItem(nodeId, index)}>
        ✕
      </button>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Overlay sections: relationship, group, summary
// ---------------------------------------------------------------------------

function RelationshipSection({ rel }: { rel: Relationship }): JSX.Element {
  const store = useStore();
  const [label, setLabel] = useState(rel.label ?? "");
  useEffect(() => setLabel(rel.label ?? ""), [rel.id, rel.label]); // eslint-disable-line react-hooks/exhaustive-deps
  const a = store.doc.node(rel.fromId);
  const b = store.doc.node(rel.toId);
  const heads = relHeads(rel);
  return (
    <div className="inspector-section">
      <div className="inspector-label">Relationship</div>
      <p className="muted">{a?.title ?? "?"} → {b?.title ?? "?"}</p>
      <div className="field">
        <span>Label</span>
        <input
          value={label}
          placeholder="(none)"
          onChange={(e) => setLabel(e.target.value)}
          onBlur={() => { if (label !== (rel.label ?? "")) store.setRelationship(rel.id, { label: label.trim() || undefined }); }}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        />
      </div>
      <div className="field">
        <span>Colour</span>
        <ColorSwatch value={rel.color} fallback="#4f46e5" title="Arrow colour" onPick={(hex) => store.setRelationship(rel.id, { color: hex })} />
        <button className="btn small" title="The theme's arrow colour" aria-pressed={rel.color === undefined} onClick={() => store.setRelationship(rel.id, { color: undefined })}>Auto</button>
      </div>
      <div className="color-presets" role="group" aria-label="Arrow colours">
        {DIAGRAM_PALETTE.map((p) => (
          <button key={p.name} className="color-preset color-preset-line" title={p.name} aria-label={`${p.name} arrow`} style={{ background: p.stroke }} onClick={() => store.setRelationship(rel.id, { color: p.stroke })} />
        ))}
      </div>
      <div className="field">
        <span>Line</span>
        <select value={rel.connector ?? "curved"} onChange={(e) => store.setRelationship(rel.id, { connector: e.target.value as ConnectorStyle })}>
          <option value="curved">curved</option>
          <option value="straight">straight</option>
          <option value="elbow">elbow</option>
        </select>
      </div>
      <div className="field">
        <span>Line style</span>
        <select value={rel.lineStyle ?? "dashed"} onChange={(e) => store.setRelationship(rel.id, { lineStyle: e.target.value as Relationship["lineStyle"] })}>
          <option value="solid">solid</option>
          <option value="dashed">dashed</option>
          <option value="dotted">dotted</option>
        </select>
      </div>
      <div className="field">
        <span>Width</span>
        <input type="number" min={0.5} max={12} step={0.5} value={relWidth(rel)}
          onChange={(e) => { const v = Number(e.target.value); if (v > 0) store.setRelationship(rel.id, { width: Math.min(12, v) }); }} />
      </div>
      {/* Heads: picking one writes start/endArrow; `bidirectional` stays only
          as the fallback older documents are read with (relHeads). */}
      <div className="field">
        <span>Start</span>
        <select value={heads.start} onChange={(e) => store.setRelationship(rel.id, { startArrow: e.target.value as ArrowHead, bidirectional: undefined })}>
          {HEADS.map((h) => <option key={h} value={h}>{h}</option>)}
        </select>
      </div>
      <div className="field">
        <span>End</span>
        <select value={heads.end} onChange={(e) => store.setRelationship(rel.id, { endArrow: e.target.value as ArrowHead, startArrow: heads.start, bidirectional: undefined })}>
          {HEADS.map((h) => <option key={h} value={h}>{h}</option>)}
        </select>
      </div>
      <div className="inspector-actions">
        <button className="btn small" title="Swap source and target" onClick={() => store.setRelationship(rel.id, {
          fromId: rel.toId, toId: rel.fromId, fromAnchor: rel.toAnchor, toAnchor: rel.fromAnchor, startArrow: heads.end, endArrow: heads.start, bidirectional: undefined,
          waypoints: rel.waypoints ? [...rel.waypoints].reverse() : undefined,
        })}>⇄ Reverse</button>
        {(rel.fromAnchor || rel.toAnchor) && (
          <button className="btn small" title="Let both ends float to the nearest side again" onClick={() => store.setRelationship(rel.id, { fromAnchor: undefined, toAnchor: undefined })}>Unpin ends</button>
        )}
        {(rel.waypoints?.length || rel.labelOffset) && (
          <button className="btn small" title="Remove the bends and put the label back in the middle" onClick={() => store.setRelationship(rel.id, { waypoints: undefined, labelOffset: undefined })}>Reset route</button>
        )}
      </div>
      <p className="muted">Drag an end onto another topic or side to move it. Drag a handle on the line to bend it (double-click a bend to remove it); drag the label to move it. Hold Alt to place off the grid.</p>
      <button className="btn small danger" onClick={() => store.deleteSelectedRelationship()}>Delete relationship</button>
    </div>
  );
}

function GroupSection({ grp }: { grp: Group }): JSX.Element {
  const store = useStore();
  const [label, setLabel] = useState(grp.label ?? "");
  const labelRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => setLabel(grp.label ?? ""), [grp.id, grp.label]);
  // A double-click on the group's line or tab on the canvas asks for this
  // field (G2): the title is a plain string edited here, never on the canvas.
  useEffect(() => {
    const onFocus = (e: Event): void => {
      if ((e as CustomEvent<{ id: string }>).detail?.id !== grp.id) return;
      labelRef.current?.focus();
      labelRef.current?.select();
    };
    window.addEventListener("r-node:focus-group-title", onFocus);
    return () => window.removeEventListener("r-node:focus-group-title", onFocus);
  }, [grp.id]);
  const commitLabel = (): void => {
    const next = label.trim();
    if (next !== (grp.label ?? "")) store.setGroup(grp.id, { label: next || undefined });
  };
  return (
    <div className="inspector-section">
      <div className="inspector-label">Group</div>
      <input
        ref={labelRef}
        className="inspector-title"
        value={label}
        placeholder="Title (optional)"
        data-help="Group title"
        data-help-more="Shown in a tab on the boundary's top edge. Double-click the boundary on the map to jump here."
        onChange={(e) => setLabel(e.target.value)}
        onBlur={commitLabel}
        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
      />
      <label className="field">
        <span>Show title</span>
        <input type="checkbox" checked={!grp.hideLabel} onChange={(e) => store.setGroup(grp.id, { hideLabel: e.target.checked ? undefined : true })} />
      </label>
      <p className="muted">{grp.memberIds.length === 1 ? "1 topic enclosed" : `${grp.memberIds.length} topics enclosed`}</p>
      <div className="field">
        <span>Shape</span>
        <select value={grp.shape ?? "rounded"} onChange={(e) => store.setGroup(grp.id, { shape: e.target.value === "rounded" ? undefined : (e.target.value as GroupShape) })}>
          {GROUP_SHAPES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>
      <div className="inspector-sublabel">Line</div>
      <BorderPicker
        value={{ color: grp.color, width: grp.borderWidth, style: grp.lineStyle }}
        defaultWidth={DEFAULT_GROUP_BORDER_WIDTH}
        defaultStyle="dashed"
        widths={GROUP_WIDTHS}
        onChange={(p) => store.setGroup(grp.id, {
          ...("color" in p ? { color: p.color } : {}),
          ...("width" in p ? { borderWidth: p.width } : {}),
          ...("style" in p ? { lineStyle: p.style } : {}),
        })}
        // Back to "no choice at all", not to a grey copied out of the theme:
        // a group with no fields follows the theme wherever it goes.
        onReset={() => store.setGroup(grp.id, { color: undefined, borderWidth: undefined, lineStyle: undefined })}
      />
      <div className="inspector-sublabel">Fill</div>
      <div className="border-row colors">
        <button
          type="button"
          className={`ctx-swatch group-nofill${grp.fill ? "" : " active"}`}
          title="No fill"
          onClick={() => store.setGroup(grp.id, { fill: undefined })}
        />
        {THEMES.light.branch.map((c) => (
          <button
            key={c}
            type="button"
            className={`ctx-swatch${grp.fill === c ? " active" : ""}`}
            style={{ background: c }}
            title={c}
            onClick={() => store.setGroup(grp.id, { fill: c })}
          />
        ))}
        <input
          type="color"
          className="ctx-color"
          title="Custom fill"
          value={grp.fill ?? "#4f46e5"}
          onChange={(e) => store.setGroup(grp.id, { fill: e.target.value })}
        />
      </div>
      <div className="inspector-actions group-actions">
        <button className="btn small danger" onClick={() => store.deleteGroup(grp.id)}>Delete group</button>
      </div>
    </div>
  );
}

function SummarySection({ sum }: { sum: Summary }): JSX.Element {
  const store = useStore();
  const [label, setLabel] = useState(sum.label ?? "");
  useEffect(() => setLabel(sum.label ?? ""), [sum.id, sum.label]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="inspector-section">
      <div className="inspector-label">Summary</div>
      <p className="muted">{sum.memberIds.length} topics spanned</p>
      <div className="field">
        <span>Label</span>
        <input
          value={label}
          placeholder="Summary"
          onChange={(e) => setLabel(e.target.value)}
          onBlur={() => { if (label !== (sum.label ?? "")) store.setSummary(sum.id, { label: label.trim() || undefined }); }}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        />
      </div>
      <button className="btn small danger" onClick={() => store.deleteSummary(sum.id)}>Delete summary</button>
    </div>
  );
}

/** A number field that writes once, on Enter or when it loses focus (one undo step). */
function GeometryInput({ label, value, onCommit }: { label: string; value: number; onCommit: (v: number) => void }): JSX.Element {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = (): void => {
    const v = Number(draft);
    if (Number.isFinite(v) && v !== value) onCommit(v);
    else setDraft(String(value));
  };
  return (
    <label className="geometry-input">
      <span>{label}</span>
      <input
        type="number"
        value={draft}
        aria-label={label}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
      />
    </label>
  );
}
