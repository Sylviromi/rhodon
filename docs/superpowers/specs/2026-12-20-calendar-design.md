# Calendar — design

A basic calendar (month view, create/edit events) plus a saved script panel
for bulk-creating events from date-range rules: weekdays only, holiday-aware,
optionally linked as a series, tagged, colored, main/non-main.

## Why

Requested as a way to both manually place events on a calendar and, in one
step, fill in large batches of events ("mark the next 4 weeks as something,
weekdays only, skipping holidays, not as the main event for that day")
without clicking through each day.

## Scope for this spec

In scope: data model, sync, holiday data, the script language (grammar,
execution, errors), calendar view UI, host integration on desktop and
mobile.

Out of scope (explicit follow-ups, not silently dropped):
- Bulk delete/retag via script (create-only for v1 — deleting/editing
  existing events stays a manual UI action).
- Multiple calendars per vault (one fixed calendar per vault for v1).
- Markdown export/import of calendar events.
- Recurring-event *editing* UI ("edit all in this series") — scripts can tag
  a batch with a shared `seriesId` at creation time, but no UI consumes that
  grouping yet; it's there for a later follow-up to build on.

## Data model

One fixed, always-present Yjs doc per vault, identified the same way as
other docs (`<id>` in `.rhodon/docs/<id>.yrs`) but with a well-known fixed id
("calendar") — not a creatable/deletable file. No new manifest structure, no
file-kind plumbing (no "New Calendar" action, no rename, no trash): it's a
singleton entry point, closer to how the manifest doc itself is handled than
to how canvas boards are handled.

```
doc "calendar"
├── holidayRegion: string           // e.g. "US" — synced so all devices agree
├── script: Y.Text                  // the saved script panel's source
└── events: Y.Map<event-id, Y.Map>
      title: string
      date: string ("YYYY-MM-DD")
      allDay: bool
      start, end: string?           // "HH:MM", only when !allDay
      color: string?
      tag: string?
      main: bool                    // priority flag (bold/first in a day's list), default false
      noteId: string?               // optional link to an existing vault note
      seriesId: string?             // set only when a script run opts into SERIES true
```

**Approaches considered:**
- **Chosen — one Y.Map of events in a singleton doc.** Simplest model for a
  "one calendar per vault" feature: a single doc, a single CRDT structure,
  concurrent edits to different events merge cleanly via `Y.Map` semantics
  (same guarantee the canvas board's node map gets).
- Rejected — one doc per event. Mirrors notes' granularity but multiplies
  doc count for no benefit; events are small and don't need independent
  version history or sync granularity.
- Rejected — a file-kind calendar (like canvas boards, creatable/named/
  trashable). Over-built for "there's one calendar" — no create/rename/
  trash UI, no tree/file-list integration needed, so this is strictly less
  work and matches the request.

## Sync

No protocol or server changes. The calendar doc pushes/pulls exactly like a
note's or canvas board's doc — `crates/proto` and `crates/server` only ever
see "a doc id and an opaque Yjs update blob." The doc is created locally on
first open (same as other lazily-created docs) if it doesn't exist yet, so
no server-side provisioning step is needed either.

## Holidays

A small embedded dataset of holiday *rules* per region, not a year-by-year
list (which would go stale). Each rule is one of:
- Fixed date: `{ month, day }` (e.g. Jan 1)
- Nth weekday of month: `{ month, weekday, n }`, `n` negative counts from the
  end (e.g. 3rd Monday of January, last Monday of May)
- Easter-offset: `{ offsetDays }` relative to that year's Easter Sunday,
  computed via the standard Anonymous Gregorian algorithm (e.g. Good Friday
  = -2, Easter Monday = +1)

Lives in the shared JS bundle (same place both hosts already load the note
editor and canvas renderer from) as a plain data file — not duplicated in
Rust or Kotlin, and not fetched from a network service, so holiday checks
work fully offline. `holidayRegion` lives on the calendar doc (not local
settings) so it's a synced, vault-wide choice, with a dropdown in the
calendar view to change it. v1 ships rule data for a handful of regions;
adding more later is just adding more rule data, no code changes.

## Script language

SQL-ish, one statement per line or `;`-separated, create-only:

```
ADD EVENT "Gym"
FROM 2026-12-21 FOR 4 weeks
WHERE weekday AND NOT holiday
TAG fitness MAIN false
```

Grammar (informal):
```
statement  := "ADD EVENT" string range ["WHERE" cond] [attrs]
range      := "FROM" date "FOR" int unit        // unit: days | weeks | months
            | "FROM" date "TO" date
cond       := term (("AND") term)*
term       := ["NOT"] ("weekday" | "weekend" | "holiday")
attrs      := ("TAG" string | "COLOR" string | "MAIN" bool | "SERIES" bool)*
```

Semantics:
- Expands the date range to individual dates, keeps only those matching
  `WHERE` (default: all dates if omitted), creates one all-day event per
  remaining date with the given title and attributes.
- `MAIN` defaults to `false` (bulk-created events don't hijack a day's
  headline slot unless asked to).
- `SERIES true` generates one shared `seriesId` (a fresh id) for every event
  that single statement creates; `SERIES false` (default) leaves `seriesId`
  unset, so each created event is independent.
- Script-created events are always all-day; timed events stay a manual,
  one-at-a-time UI action.

Execution:
- A small hand-written parser in JS (the grammar is tiny and regular — no
  parser-generator dependency).
- The whole script is parsed and validated *before* anything runs: any
  statement failing to parse reports its line number and reason, and no
  events are created.
- On "Run," all resulting events across all statements are added to
  `events` inside one Yjs transaction — atomic from the sync/undo
  perspective (one `UndoManager` step undoes the whole run).

## UI / host integration

- A fixed "Calendar" entry point in desktop's sidebar and mobile's drawer,
  next to Vaults/Settings — opens the calendar view in place of a note
  editor. No tree.js / mobile file-list changes needed, since the calendar
  isn't a file kind.
- Calendar view: month grid; each day cell lists its events (the `main`
  event, if any, shown bold/first); clicking a day opens a create-event
  form, clicking an event opens it for editing; a region dropdown for
  `holidayRegion`.
- A toggleable script panel (open/close) bound to the `script` field, with a
  "Run" button and inline parse-error display.
- Rendered by the same shared JS bundle the note editor and canvas board
  already use, so both Tauri desktop and the Android WebView get month
  view, event editing, and the script panel from one implementation —
  mouse and touch are just different pointer events on it.

## Testing

- `crates/core`: CRDT shape tests for the calendar doc — event add/edit/
  delete merge behavior under concurrent edits, lazy doc creation on first
  open, following `vault.rs`'s existing test patterns.
- JS: parser unit tests (every grammar rule, valid and invalid statements,
  line/reason on failure); holiday rule unit tests including the
  Easter-offset computation across several years; an integration test that
  a script run produces exactly the expected event set and nothing else.
- Sync: a regression test asserting the calendar doc pushes/pulls through
  `sync()` like any other doc.
- UI: month grid rendering, event CRUD, script panel open/close/run and its
  error display, mobile parity for all of the above.
