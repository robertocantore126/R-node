<img width="128" height="128" alt="R-node" src="src/assets/logo.png" />

# R-node

**A visual thinking and mind-mapping workspace.**

Think in branches, sketch in boxes, study from what you wrote — all in one
keyboard-first app. Each document is a single `.rnode` file that opens on the
desktop and in the browser, with its pictures inside it.

---

## Two kinds of documents

### 🧠 Mind maps — structured

The map lays itself out. You write; R-node places every topic.

- **Enter** adds a sibling, **Tab** a child, arrows move between topics,
  **Shift+Tab** promotes. You never drag a box into place.
- Nine structures for the same content: mind map, logic chart, tree, org
  chart, timeline, fishbone, matrix, tree table and freeform.
- Branch colours that follow the hierarchy, boundaries (groups), summaries,
  callouts and relationship arrows between any two topics.
- Rich text, notes, tasks (status, priority, progress), and pictures on any
  side of a topic.

### ✏️ Diagrams — freeform

A draw.io-style page where you place things yourself.

- A4 paper that grows page by page as you work; shapes from the palette,
  dropped or clicked onto it.
- **Tab** still grows a tree from any shape — children line up and re-flow
  automatically, with arrows that share one trunk.
- Free text, free pictures (Ctrl+V pastes right under the pointer), arrows
  with bends, and pen ink.
- Paste a draw.io diagram — or ask any AI chat for one — and it becomes
  editable shapes and arrows.

---

## Special topics

Any topic of a mind map can be more than a line of text. Right-click it to add:

| Topic | What it is |
| --- | --- |
| **Freeform canvas** | A small whiteboard inside the map: free text, pictures, shapes and handwriting, with its own note. |
| **Code** | A syntax-highlighted, read-only code block. Paste source into it; the language is detected. |
| **Gallery** | A grid of pictures with captions. Drop or paste images into it. |
| **Chart** | A fixed rows × columns board of picture slots (albums, films, books…), with titles and per-slot notes. The web search panel finds covers to drag in. |
| **AI diagram** | Ask any AI chat for a draw.io diagram and import its answer as a freeform canvas. |

### Study tools

Every topic can carry **quizzes** and **flashcard decks**. R-node copies a
ready-made prompt for the branch; paste it into any AI chat, paste the answer
back, and review it in its own window. Wrong answers can be marked on the map.

**AI expand** works the same way: copy a branch as a prompt, paste the reply,
and only the new subtopics are added.

---

## Also

- **Fast** — a single canvas, no element per topic; smooth at 10,000+ topics.
- **Yours** — nothing is saved until you press **Ctrl+S**; no hidden autosave,
  no account, no cloud.
- **Everything undoable**, a command palette (**Ctrl+K**), search (**Ctrl+F**),
  an outline panel and six themes.
- **Export** to PDF (pages, or a phone-sized version), an interactive HTML
  viewer, or Markdown.

## Install

Download the latest Windows build — installer, MSI or portable `.exe`:

**[R-node releases](https://github.com/robertocantore126/R-node/releases/latest)**

## Develop

Requires Node.js 18+, Rust stable and the Tauri CLI.

```bash
npm install
cargo install tauri-cli --locked

npm run dev        # web version → http://localhost:5173
cargo tauri dev    # desktop app
```

Build the desktop installer:

```bash
cargo tauri build  # src-tauri/target/release/bundle/
```

Run the tests:

```bash
npm test
```

More in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and
[docs/AGENT_GUIDE.md](docs/AGENT_GUIDE.md).
