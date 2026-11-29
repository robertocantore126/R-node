# R-node 0.4.1

Diagram fixes, and pasting that lands where you point. Maps and diagrams saved with earlier versions open as before.

## Diagrams

- **Tab trees lay themselves out, like mind-map topics.** A shape's Tab children can no longer be dragged out of place: dragging one up or down reorders it among its siblings, and dropping it on another shape makes it that shape's child. The top shape still moves freely, taking its whole tree with it.
- Children reposition automatically when a shape grows: a bigger picture, longer text or a resized box re-flows the tree.
- Arrows from one parent share a single trunk, drawn one arrow wide instead of thicker where they overlap.
- Nothing is created off the paper: new shapes, text, pictures and canvases go on the page (or the page that grew under the pointer), never into the empty space around it.
- Pictures inside shapes resize from the handle you grab, and a fixed-size shape widens to fit the picture.
- Shift+Tab promotes a shape in its tree; Ctrl+C / Ctrl+X take the shape's whole tree with it; deleting a shape keeps groups and summaries consistent.

## Pasting

- **Ctrl+V pastes under the pointer.** A picture is centred where the mouse is, and pasted text starts there.
- A cut or copied picture now goes into the selected shape or topic, instead of reappearing next to where it was cut from.

## Fixes

- Ctrl+S no longer flashes the map black: the status bar keeps one height while saving, and the map repaints immediately after any resize.
- Align, distribute and arrow-key nudges move only what actually changed, and undo restores reordered siblings in their old order.
