# Changelog

What changed in each release, for people using Rhodon. The release workflow
publishes the section for a tag as its release notes, and the in-app update
popup shows it: write a `## vX.Y.Z` section before tagging (CI refuses tags
without one). Keep it to what users notice, one line each.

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
