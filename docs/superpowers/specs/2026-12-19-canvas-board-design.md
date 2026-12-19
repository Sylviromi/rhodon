# Canvas board — design

A new file kind alongside notes: an infinite, pannable/zoomable board holding
cards (live references to existing notes), freeform text blocks, images,
freehand ink strokes, and arrows between nodes. Syncs across devices in real
time through the same CRDT pipeline notes already use. Ships on desktop and
mobile together, since both hosts already share one web editor bundle for the
note-content surface.

## Why

Requested as a feature comparable to Obsidian's Canvas (spatial board of
linked notes) merged with freehand drawing (closer to Excalidraw/tldraw) —
the user wants both on the same surface, not separate modes.

## Scope for this spec

In scope: data model, sync, disk format, vault-tree/file-kind integration on
both hosts, and the full v1 interaction set (cards, text blocks, images,
strokes, arrows, move/resize/select/delete/color, pan/zoom, undo/redo,
trash-on-delete).

Out of scope (explicit follow-ups, not silently dropped):
- Per-version history for canvas boards (notes have snapshot-based version
  history; it doesn't map onto spatial board state — needs its own design).
- Markdown export/import of canvas boards (`export_markdown`/`import_markdown`
  only handle `.md` today; canvas boards are skipped, noted as a known gap).
- Any canvas-specific server-side feature (none needed — see Sync, below).

## Data model

One Yjs document per board (same granularity as a note), identified the same
way notes are (`<id>` in `.rhodon/docs/<id>.yrs`), but shaped for structured
state instead of `Y.Text`:

```
doc
├── nodes: Y.Map<node-id, Y.Map>        // cards, text blocks, images, strokes
│     each node:
│       type: "card" | "text" | "image" | "stroke"
│       x, y, w, h: f64                  // stroke uses points' own bbox, no w/h
│       color: string?
│       // type == "card":  noteId: string (id of the referenced note)
│       // type == "text":  text: Y.Text
│       // type == "image": path: string (vault-relative, existing attachment)
│       // type == "stroke": points: Y.Array<[f64, f64]>, width: f64
└── arrows: Y.Array<Y.Map>              // { id, from: node-id, to: node-id, label: string? }
```

Rationale (see approaches considered below): `Y.Map`/`Y.Array` give real
CRDT merge semantics for nested, concurrently-edited structured state, so two
devices moving different nodes, drawing different strokes, or adding
different arrows merge cleanly — the same guarantee notes get for concurrent
text edits, just at the node level instead of the character level.

**Approaches considered:**
- **Chosen — structured Yjs doc per board** (above). Rides the existing
  `seal`/`push`/`pull`/`Update` protocol unchanged; `crates/proto` and the
  server need zero changes, since both only ever see "a doc id and an opaque
  Yjs update blob."
- Rejected — serialize the whole board as JSON inside a single `Y.Text`.
  Avoids new CRDT plumbing but merges concurrent edits as *text* diffs over
  serialized JSON, which can corrupt or produce nonsensical merges. Defeats
  the purpose of using Yjs for structured data.
- Rejected — one Yjs doc per node/stroke/arrow instead of per board. Finer
  merge granularity, but multiplies doc count into the hundreds per board,
  each needing its own file and its own push/pull/ack bookkeeping — too much
  overhead for what's usually a few dozen objects.

## Sync

No protocol or server changes. A canvas board is pushed/pulled exactly like
a note's doc: `push_pending` diffs against the server's last-known state
vector and sends an update; `S2C::Update` applies incoming updates the same
way. `crates/server` stores and relays opaque blobs regardless of kind.

**Concurrency behavior:**
- Two devices editing different nodes: merge cleanly (separate `Y.Map`
  entries).
- Two devices moving/editing the *same* node concurrently: last-write-wins
  on that node's fields — standard Yjs `Y.Map` semantics, consistent with how
  note text already merges.
- One device deletes a node another device is concurrently editing: deletion
  wins, the edit is dropped — same tombstone behavior as deleting a note
  someone else is editing today.
- Undo/redo: Yjs `UndoManager` scoped to the board doc, same mechanism notes
  already use for their text.

## Disk format & file-kind integration

- **Extension:** `.canvas`, alongside notes' `.md` in the same vault tree.
  Lives in the existing `files` manifest map (id → path) — no new manifest
  structure.
- **Readable shadow file:** like a note's `.md` mirror of its `Y.Text`, a
  board writes a `.canvas` JSON file to disk (same shape Obsidian uses for
  its own `.canvas` files) mirroring the CRDT state — diffable, inspectable,
  usable outside Rhodon.
- **Both hosts need file-kind-aware chrome changes, not just a shared
  renderer.** The note-*content* editing surface (CodeMirror + Yjs) is one
  JS implementation reused by desktop (Tauri window) and mobile (Android
  WebView) — a canvas renderer built as HTML5 canvas/SVG + JS slots into that
  same shared surface and both hosts get pan/zoom/card/stroke rendering for
  free, mouse and touch just being different pointer events on one
  implementation.
  However, the file-*list* chrome is **not** shared: desktop's `tree.js` and
  mobile's native Kotlin (`Model.kt`, `Main.kt`, `Pages.kt`) each currently
  hardcode `.md` for new-file creation, rename, path display, and trash
  listings, independently. Both need the `.md` assumption generalized to
  "known note/canvas extensions," a "New Canvas" action, a canvas icon, and
  opening a `.canvas` entry needs to load the canvas view instead of the
  markdown editor. This is mechanical but real, separate work on each host.
- **Export/import:** `export_markdown`/`import_markdown` only handle `.md`.
  Canvas boards are skipped on both export and import for v1 (listed under
  Out of scope, not silently dropped).

## Interaction / v1 feature set

- **Node types:** card (reference to an existing note by id; shows a live
  preview/snippet; opens the real note on double-click/tap — not a copy of
  its content), text block (freeform text existing only on the canvas),
  image (an existing vault attachment, reusing `is_image`), freehand stroke
  (vector path — points, color, width).
- **Arrows:** drawn between two nodes, optional text label.
- **Manipulation:** drag to move, resize cards/text blocks, multi-select and
  drag-select, delete, color tagging (cards/text/strokes), pan (drag empty
  space), zoom (scroll/pinch). No fixed grid cells — "grid" here means a
  faint alignment guide while dragging, matching Obsidian Canvas, not a
  snap-to-cell layout.
- **Trash:** deleting a board uses the same manifest-based trash mechanism
  notes use today.

## Testing

- Core (`crates/core`): unit tests for the board doc's CRDT shape — node
  create/move/delete merge behavior under concurrent edits, arrow
  create/delete, manifest integration (`.canvas` path, trash, rename) —
  following the existing `vault.rs` test patterns for notes.
- Sync: a test asserting a board doc pushes/pulls through `sync()` exactly
  like a note doc (no protocol changes expected, but worth a regression test
  given it's a new doc shape going through that path for the first time).
- UI (shared renderer): interaction tests for node drag/resize/select/delete,
  stroke drawing, arrow creation, pan/zoom, undo/redo.
- Host chrome: desktop `tree.js` and mobile file-list tests for creating,
  renaming, and trashing a `.canvas` entry alongside `.md` entries.
