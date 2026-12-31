# Changelog

What changed in each release, for people using Rhodon. The release workflow
publishes the section for a tag as its release notes, and the in-app update
popup shows it: write a `## vX.Y.Z` section before tagging (CI refuses tags
without one). Keep it to what users notice, one line each.

## v0.6.3

- Fixes the window freezing at launch on laptops with Intel and NVIDIA graphics

## v0.6.2

- A pasted or dropped image goes on its own line below the cursor instead of splitting the sentence it lands in
- The image shows right after pasting instead of its markdown text
- Notes with large images stay responsive: each image is decoded once instead of on every redraw

## v0.6.1

- Rename is just a rename now: the box holds the name only and the note or folder stays where it is (drag it in the sidebar to move it)
- A cleaner update window: what's new, download progress, and a clear installed or failed message
- The update button in the title bar turns into Restart once the new version is installed

## v0.6.0

- Export and the daily backup now include the calendar (calendar.json); importing that folder brings the events back
- Whiteboards, scrolling and resizing are much smoother on laptops with NVIDIA graphics
- Right-click menus are Rhodon's own everywhere: cut, copy, paste and formatting (bold, headings, lists, tasks...) in the editor
- New setting: download updates automatically (off by default); Rhodon tells you when one is ready and offers a restart
- Event times use the 24-hour clock; type 930, 9:30 or 21.15
- Fixed: double-clicking the title bar maximized and restored the window at once
- Fixed: the whiteboard text tool did nothing on the desktop
- Fixed: tasks written as "- []" showed wrong in the rendered view, and ticking boxes there ticked the wrong one
- Fixed: the rendered view now lays out like the editor (blank lines, bullets, numbers, quotes, code)
- Whiteboards: the live arrow shows while linking, arrows stay on cards while they move, and files take their folder's colour
- Turkish public holidays
- Phone: the new event form opens without stuttering; taps at the left edge, calendar swipes and Back work as expected

## v0.5.1

- Fixed: on GNOME (Fedora, Ubuntu) parts of the window stayed see-through; the window now has square corners there

## v0.5.0

- Whiteboards: draw arrows, rectangles and ellipses (A, R, O) instead of freehand lines; shapes move, resize, take colours and link like cards
- Whiteboards: join two things by dragging from the dots on a border; the arrow follows the pointer and snaps to the side it will join
- Whiteboards: drag a note from the sidebar or an image file onto a board
- Whiteboards: the text tool stays on; click anywhere to add another block
- The small calendar stays in the sidebar while the full calendar is open

## v0.4.0

- Calendar: month, week and day views; events with times, colours, tags and linked notes; drag an event to move it or its edge to change its length
- Calendar: repeating events shown as one connected bar, birthdays every year, public holidays for a few countries
- Calendar: a small month in the sidebar opens it; on the desktop a script panel adds many events at once
- Reminders: pick "Remind me" on an event; it shows in the app, as a desktop notification, and on the phone even when Rhodon is closed
- Whiteboards: boards next to your notes with text, note cards, images, drawing and curved arrows; saved in Obsidian's .canvas format
- Editing and preview now look the same: same font, headings, code and quotes
- New notes and whiteboards ask for a name first; left empty they are Untitled
- Room to scroll the last line up from the bottom of the window
- Rounded window corners on GNOME
- Phone: the menu button and the edge swipe open the sidebar reliably
- Phone: drag a note or folder in the sidebar to move it
- A new flat crystal icon

## v0.3.0

- Updates now come as numbered releases: a download button in the title bar shows what's new, installs with a progress bar and asks before restarting
- Live preview: markdown shows formatted while you edit, except on the line you are on; turn it off in Settings
- Version history for every note, with restore
- Every deleted note goes to Trash, including deletions from another device or a file manager
- When most notes vanish from the folder at once, they are written back instead of deleted everywhere
- An optional daily copy of every note as plain markdown
- A new look in the style of termden: rounded panels, a small sync tag, a gem icon
- The System theme follows your desktop's GTK 4 colours
- Phone: the app is now native (Kotlin and Compose) around the same editor; it updates over the old one and keeps its vaults and settings
- Phone: updates show their download progress and are checked before installing
- Preview keeps line breaks and matches the editor's spacing; renaming no longer shows .md
