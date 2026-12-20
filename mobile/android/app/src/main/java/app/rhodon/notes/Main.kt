package app.rhodon.notes

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.layout.boundsInParent
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.compose.ui.zIndex
import kotlin.math.abs

private val EdgeSwipeWidth = 24.dp
private val EdgeSwipeOpenThreshold = 48.dp

/** What a long press or the note menu acts on. */
private sealed interface Target {
    data class Note(val f: NoteFile) : Target
    data class Folder(val path: String) : Target
}

/** An open text prompt: title, starting text, what to do with the answer. */
private data class Ask(val title: String, val start: String, val ok: String, val blank: Boolean = false, val done: (String) -> Unit)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun MainScreen(model: AppModel, activity: MainActivity) {
    val p = LocalPalette.current
    val drawer = rememberDrawerState(if (model.drawerOpen) DrawerValue.Open else DrawerValue.Closed)
    // the flag follows where the drawer is heading, not where it last settled: an open animation cut short
    // (a drag, a tap mid-swipe) then flips it back, instead of leaving it stuck at true with the drawer
    // closed, which made the menu button and the edge swipe do nothing until something else reset it
    LaunchedEffect(model.drawerOpen) {
        if (model.drawerOpen != (drawer.targetValue == DrawerValue.Open)) { if (model.drawerOpen) drawer.open() else drawer.close() }
    }
    LaunchedEffect(drawer) { snapshotFlow { drawer.targetValue }.collect { model.drawerOpen = it == DrawerValue.Open } }
    BackHandler(model.drawerOpen) { model.drawerOpen = false }
    BackHandler(model.noteId == CALENDAR && !model.drawerOpen && model.pages.isEmpty()) { model.editor?.call("back") }
    LaunchedEffect(model.drawerOpen, model.pages.size) { if (model.drawerOpen || model.pages.isNotEmpty()) model.editor?.blur() }
    BackHandler(model.preview && !model.drawerOpen) { model.showPreview(false) }
    var ask by remember { mutableStateOf<Ask?>(null) }
    var target by remember { mutableStateOf<Target?>(null) }
    var links by remember { mutableStateOf<List<Hit>?>(null) }
    val editor = model.editor!!

    ModalNavigationDrawer(
        drawerState = drawer,
        gesturesEnabled = model.drawerOpen,
        drawerContent = {
            ModalDrawerSheet(drawerContainerColor = p.crust, drawerShape = RoundedCornerShape(0.dp), modifier = Modifier.width(320.dp)) {
                Drawer(model, onLong = { target = it }, onAsk = { ask = it })
            }
        },
    ) {
        // the left edge band (placed below) opens the drawer with a swipe. Watched on the way down to the page
        // rather than caught by the band itself, so a tap there still reaches the page's buttons
        var edge by remember { mutableStateOf<androidx.compose.ui.geometry.Rect?>(null) }
        Box(Modifier.fillMaxSize().pointerInput(model.drawerOpen) {
            if (model.drawerOpen) return@pointerInput
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                if (edge?.contains(down.position) != true) return@awaitEachGesture
                var dx = 0f
                var dy = 0f
                while (true) {
                    val change = awaitPointerEvent(PointerEventPass.Initial).changes.firstOrNull { it.id == down.id } ?: break
                    if (!change.pressed) break
                    dx += change.positionChange().x
                    dy += change.positionChange().y
                    // mostly vertical: a scroll, leave it to the page
                    if (kotlin.math.abs(dy) > kotlin.math.abs(dx) && kotlin.math.abs(dy) > viewConfiguration.touchSlop) break
                    if (dx > EdgeSwipeOpenThreshold.toPx()) { model.drawerOpen = true; change.consume(); break }
                }
            }
        }) {
            Column(Modifier.fillMaxSize().background(p.crust).systemBarsPadding().imePadding().padding(Gap)) {
                TopBar(model, onRename = { files -> files?.let { f -> ask = Ask("Rename", f.name, "Rename") { model.rename(f, it) } } },
                    onMenu = { target = it }, onLinks = { model.act { links = model.backlinks() } })
                Spacer(Modifier.height(Gap))
                Panel(Modifier.weight(1f).fillMaxWidth(), color = p.bg) {
                    EditorView(editor, Modifier.fillMaxSize())
                }
                // above the keyboard while writing; gone with the keyboard, however it was closed
                if (WindowInsets.isImeVisible && model.pages.isEmpty() && !model.drawerOpen && !model.preview && ask == null && model.noteId != CALENDAR && model.files.none { it.id == model.noteId && it.board }) {
                    Spacer(Modifier.height(Gap))
                    FormatBar(model)
                }
            }
            if (!model.drawerOpen) {
                val view = LocalView.current
                val density = LocalDensity.current
                // the strip must be at least as wide as Android's own back-gesture area, or that area
                // always wins the touch before our exclusion rect (set below) can even apply
                var edgeWidth by remember { mutableStateOf(EdgeSwipeWidth) }
                DisposableEffect(Unit) {
                    val inset = ViewCompat.getRootWindowInsets(view)?.getInsets(WindowInsetsCompat.Type.systemGestures())?.left ?: 0
                    with(density) { if (inset.toDp() > edgeWidth) edgeWidth = inset.toDp() + 8.dp }
                    onDispose { view.systemGestureExclusionRects = emptyList() }
                }
                // only this edge band opens the drawer on swipe; it starts below the top bar, clear of the menu button
                Box(
                    Modifier.align(Alignment.CenterStart).fillMaxHeight().statusBarsPadding().padding(top = Gap + 52.dp + Gap).width(edgeWidth)
                        .onGloballyPositioned { c ->
                            // Android honours at most 200dp of exclusion per edge, keeping the bottom-most part of a
                            // taller request; so ask for one 200dp band mid-screen, where the thumb starts a swipe
                            val b = c.boundsInWindow()
                            edge = c.boundsInParent()
                            val half = with(density) { 100.dp.toPx() }.coerceAtMost(b.height / 2)
                            val mid = b.top + b.height * 0.55f
                            view.systemGestureExclusionRects = listOf(android.graphics.Rect(b.left.toInt(), (mid - half).toInt(), b.right.toInt(), (mid + half).toInt()))
                        },
                )
            }
        }
    }

    target?.let { t -> ItemSheet(model, t, onAsk = { ask = it }, onClose = { target = null }) }
    ask?.let { a -> TextPrompt(a, onClose = { ask = null }) }
    links?.let { l -> LinksDialog(model, l, onClose = { links = null }) }
}

@Composable
private fun TopBar(model: AppModel, onRename: (NoteFile?) -> Unit, onMenu: (Target) -> Unit, onLinks: () -> Unit) {
    val p = LocalPalette.current
    val file = model.files.firstOrNull { it.id == model.noteId }
    var menu by remember { mutableStateOf(false) }
    Panel(Modifier.fillMaxWidth().height(52.dp)) {
        Row(Modifier.fillMaxSize().padding(horizontal = 2.dp), verticalAlignment = Alignment.CenterVertically) {
            if (model.loose != null) IconBtn(Icons.back, "Back to the vault") { model.closeLoose() }
            else IconBtn(Icons.menu, "Notes") { model.drawerOpen = true }
            Column(Modifier.weight(1f).clickable(enabled = file != null) { onRename(file) }.padding(horizontal = 6.dp)) {
                Text(file?.name ?: model.title.ifEmpty { "No note open" }, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                val dir = file?.dir ?: ""
                if (dir.isNotEmpty()) Text(dir, color = p.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (model.loose == null) NetDot(model)
            if (model.noteId != CALENDAR && file?.board != true) IconBtn(if (model.preview) Icons.edit else Icons.eye, if (model.preview) "Edit" else "Rendered view", tint = p.fg) { model.showPreview(!model.preview) }
            if (file != null) Box {
                IconBtn(Icons.more, "More") { menu = true }
                DropdownMenu(menu, { menu = false }, containerColor = p.panel) {
                    DropdownMenuItem({ Text("Rename") }, { menu = false; onRename(file) }, leadingIcon = { Icon(Icons.edit, null) })
                    DropdownMenuItem({ Text("Linked from") }, { menu = false; onLinks() }, leadingIcon = { Icon(Icons.link, null) })
                    DropdownMenuItem({ Text("Version history") }, { menu = false; model.showHistory(file) }, leadingIcon = { Icon(Icons.history, null) })
                    DropdownMenuItem({ Text("Delete", color = p.red) }, { menu = false; model.delete(file) }, leadingIcon = { Icon(Icons.delete, null, tint = p.red) })
                }
            }
        }
    }
}

/** Sync state as a coloured dot; the drawer spells it out. */
@Composable
private fun NetDot(model: AppModel) {
    val p = LocalPalette.current
    Box(Modifier.padding(horizontal = 8.dp)) { Dot(netColor(model.net, p)) }
}

fun netColor(net: String, p: Palette) = when (net) {
    "on" -> p.green
    "off" -> p.red
    "local" -> p.muted
    else -> p.yellow
}

fun netLabel(net: String) = when (net) {
    "on" -> "Synced"
    "off" -> "Offline"
    "local" -> "Local only"
    else -> "Connecting"
}

private val FORMATS: List<Triple<String, ImageVector, String>> = listOf(
    Triple("undo", Icons.undo, "Undo"), Triple("redo", Icons.redo, "Redo"),
    Triple("task", Icons.task, "Checkbox"), Triple("bullet", Icons.bullet, "List"), Triple("numbered", Icons.numbered, "Numbered list"),
    Triple("heading", Icons.heading, "Heading"), Triple("bold", Icons.bold, "Bold"), Triple("italic", Icons.italic, "Italic"),
    Triple("strike", Icons.strike, "Strikethrough"), Triple("code", Icons.code, "Code"), Triple("quote", Icons.quote, "Quote"),
    Triple("link", Icons.link, "Link to a note"), Triple("tag", Icons.tag, "Tag"), Triple("image", Icons.image, "Image"),
    Triple("outdent", Icons.outdent, "Outdent"), Triple("indent", Icons.indent, "Indent"),
)

/** Formatting buttons above the keyboard; scrolls sideways when they do not fit. */
@Composable
private fun FormatBar(model: AppModel) {
    val keyboard = LocalSoftwareKeyboardController.current
    Panel(Modifier.fillMaxWidth().height(48.dp)) {
        Row(Modifier.fillMaxSize(), verticalAlignment = Alignment.CenterVertically) {
            Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
                for ((cmd, icon, label) in FORMATS) IconBtn(icon, label, size = 21.dp) { model.format(cmd) }
            }
            IconBtn(Icons.keyboardHide, "Hide the keyboard", tint = LocalPalette.current.muted) { keyboard?.hide(); model.editor?.web?.clearFocus() }
        }
    }
}

// ---- the drawer ----

private data class TreeRow(val path: String, val name: String, val depth: Int, val file: NoteFile?, val open: Boolean)

private fun parents(dir: String): List<String> = if (dir.isEmpty()) emptyList() else dir.split('/').runningReduce { a, b -> "$a/$b" }

/** Folders first, then notes, each level sorted, inside open folders only. */
private fun treeRows(files: List<NoteFile>, dirs: List<String>, open: Set<String>): List<TreeRow> {
    val all = (dirs.flatMap { parents(it) } + files.flatMap { parents(it.dir) }).toSortedSet()
    val out = mutableListOf<TreeRow>()
    fun walk(parent: String, depth: Int) {
        for (d in all.filter { it.substringBeforeLast('/', "") == parent }.sortedBy { it.lowercase() }) {
            out += TreeRow(d, d.substringAfterLast('/'), depth, null, d in open)
            if (d in open) walk(d, depth + 1)
        }
        for (f in files.filter { it.dir == parent }.sortedBy { it.name.lowercase() }) out += TreeRow(f.path, f.name, depth, f, false)
    }
    walk("", 0)
    return out
}

/** Each folder keeps its own colour, from its name. */
private fun folderColor(name: String, p: Palette): Color {
    val hue = abs(name.hashCode() * 2654435761L % 360).toFloat()
    return Color.hsl(hue, 0.45f, if (p.dark) 0.7f else 0.42f)
}

@Composable
private fun Drawer(model: AppModel, onLong: (Target) -> Unit, onAsk: (Ask) -> Unit) {
    val p = LocalPalette.current
    Column(Modifier.fillMaxHeight().systemBarsPadding().padding(Gap)) {
        Panel(Modifier.fillMaxWidth()) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 14.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(model.vaultName, Modifier.weight(1f), fontSize = 17.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Spacer(Modifier.width(8.dp))
                Pill(netLabel(model.net), fg = netColor(model.net, p), bg = p.bg)
            }
        }
        Spacer(Modifier.height(Gap))
        Panel(Modifier.fillMaxWidth().clickable { model.pages.add(Page.Search) }) {
            Row(Modifier.padding(horizontal = 14.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.search, null, Modifier.size(20.dp), tint = p.muted)
                Spacer(Modifier.width(10.dp))
                Text("Search notes", color = p.muted)
            }
        }
        if (model.updateBuild != null) {
            Spacer(Modifier.height(Gap))
            UpdateCard(model)
        }
        Spacer(Modifier.height(Gap))
        Panel(Modifier.weight(1f).fillMaxWidth()) {
            val rows = treeRows(model.files, model.dirs, model.openDirs)
            if (rows.isEmpty()) Text("No notes yet", Modifier.padding(16.dp), color = p.muted)
            // Window-space bounds of each visible row, kept up to date so a drag can tell which row it is over.
            val rowBounds = remember { mutableStateMapOf<String, Rect>() }
            var dragging by remember { mutableStateOf<TreeRow?>(null) }
            var dragOffset by remember { mutableStateOf(Offset.Zero) }
            var hoverPath by remember { mutableStateOf<String?>(null) }
            LazyColumn(Modifier.fillMaxSize().padding(vertical = 6.dp)) {
                items(rows, key = { it.path + (it.file?.id ?: "/") }) { r ->
                    val on = r.file != null && r.file.id == model.noteId
                    val isDragged = dragging?.path == r.path
                    val isDropTarget = !isDragged && dragging != null && hoverPath == r.path
                    Row(
                        Modifier.fillMaxWidth()
                            .onGloballyPositioned { rowBounds[r.path] = it.boundsInWindow() }
                            .zIndex(if (isDragged) 1f else 0f)
                            .graphicsLayer { if (isDragged) { translationX = dragOffset.x; translationY = dragOffset.y; scaleX = 1.03f; scaleY = 1.03f } }
                            .padding(horizontal = 6.dp)
                            .then(if (isDragged) Modifier.shadow(10.dp, RoundedCornerShape(9.dp)) else Modifier)
                            .clip(RoundedCornerShape(9.dp))
                            .background(if (isDragged) p.panel else if (isDropTarget) p.accentBg else if (on) p.accentBg else Color.Transparent)
                            .then(
                                when {
                                    isDragged -> Modifier.border(1.5.dp, p.accent, RoundedCornerShape(9.dp))
                                    isDropTarget -> Modifier.border(2.dp, p.accent, RoundedCornerShape(9.dp))
                                    else -> Modifier
                                },
                            )
                            .clickable { if (r.file != null) model.open(r.file) else model.toggleDir(r.path) }
                            .pointerInput(r.path) {
                                // shortcut: hover uses the row's centre plus the drag delta, not the exact finger position; fine at this row height
                                detectDragGesturesAfterLongPress(
                                    onDragStart = { dragging = r; dragOffset = Offset.Zero; hoverPath = null },
                                    onDrag = { change, amount ->
                                        change.consume()
                                        dragOffset += amount
                                        val y = (rowBounds[r.path]?.center?.y ?: 0f) + dragOffset.y
                                        hoverPath = rowBounds.entries.firstOrNull { (k, b) -> k != r.path && y in b.top..b.bottom }?.key
                                    },
                                    onDragEnd = {
                                        val destRow = hoverPath?.let { h -> rows.firstOrNull { it.path == h } }
                                        val destDir = if (destRow != null) (destRow.file?.dir ?: destRow.path) else null
                                        if (destDir != null) {
                                            if (r.file != null) {
                                                if (destDir != r.file.dir) model.move(r.file, destDir)
                                            } else if (destDir != r.path && destDir != r.path.substringBeforeLast('/', "") && !destDir.startsWith("${r.path}/")) {
                                                model.moveDir(r.path, destDir)
                                            }
                                        }
                                        dragging = null; dragOffset = Offset.Zero; hoverPath = null
                                    },
                                    onDragCancel = { dragging = null; dragOffset = Offset.Zero; hoverPath = null },
                                )
                            }
                            .padding(start = 10.dp + 16.dp * r.depth, end = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        val icon = if (r.file != null) (if (r.file.board) Icons.board else Icons.note) else if (r.open) Icons.folderOpen else Icons.folder
                        Icon(icon, null, Modifier.size(19.dp), tint = if (r.file != null) p.muted else folderColor(r.name, p))
                        Spacer(Modifier.width(12.dp))
                        Text(r.name, Modifier.weight(1f), fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal)
                        IconBtn(Icons.more, "Options", tint = p.muted, size = 18.dp) { onLong(if (r.file != null) Target.Note(r.file) else Target.Folder(r.path)) }
                    }
                }
            }
        }
        Spacer(Modifier.height(Gap))
        Panel(Modifier.fillMaxWidth()) {
            Row(Modifier.fillMaxWidth().padding(4.dp), horizontalArrangement = Arrangement.SpaceEvenly) {
                IconBtn(Icons.vaults, "Vaults", tint = p.muted) { model.pages.add(Page.Vaults) }
                IconBtn(Icons.add, "New note") { onAsk(Ask("New note", "", "Create", blank = true) { model.newNote(name = it) }) }
                IconBtn(Icons.newFolder, "New folder") { onAsk(Ask("New folder", "", "Create") { model.newFolder(it) }) }
                IconBtn(Icons.board, "New whiteboard") { onAsk(Ask("New whiteboard", "", "Create", blank = true) { model.newNote(ext = ".canvas", name = it) }) }
                IconBtn(Icons.calendar, "Calendar") { model.openCalendar() }
                IconBtn(Icons.settings, "Settings") { model.pages.add(Page.Settings) }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ItemSheet(model: AppModel, t: Target, onAsk: (Ask) -> Unit, onClose: () -> Unit) {
    val p = LocalPalette.current
    ModalBottomSheet(onClose, containerColor = p.panel) {
        Column(Modifier.padding(bottom = 24.dp)) {
            val title = when (t) { is Target.Note -> t.f.name; is Target.Folder -> t.path }
            Text(title, Modifier.padding(horizontal = 24.dp, vertical = 8.dp), color = p.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
            @Composable
            fun item(label: String, icon: ImageVector, color: Color = p.fg, fn: () -> Unit) =
                SetRow(label, icon = icon, titleColor = color, onClick = { onClose(); fn() })
            when (t) {
                is Target.Note -> {
                    item("Rename", Icons.edit) { onAsk(Ask("Rename", t.f.name, "Rename") { model.rename(t.f, it) }) }
                    if (!t.f.board) item("Version history", Icons.history) { model.showHistory(t.f) }
                    item("Delete", Icons.delete, p.red) { model.delete(t.f) }
                }
                is Target.Folder -> {
                    item("New note here", Icons.add) { onAsk(Ask("New note in ${t.path}", "", "Create", blank = true) { model.newNote(t.path, name = it) }) }
                    item("New whiteboard here", Icons.board) { onAsk(Ask("New whiteboard in ${t.path}", "", "Create", blank = true) { model.newNote(t.path, ".canvas", it) }) }
                    item("New folder here", Icons.newFolder) { onAsk(Ask("New folder in ${t.path}", "", "Create") { model.newFolder("${t.path}/${it.trim('/')}") }) }
                    item("Rename", Icons.edit) { onAsk(Ask("Rename folder", t.path.substringAfterLast('/'), "Rename") { model.renameDir(t.path, it) }) }
                    item("Delete folder and its notes", Icons.delete, p.red) { model.deleteDir(t.path) }
                }
            }
        }
    }
}

/** A one-line prompt; the text starts selected after its last slash, so typing replaces just the name. */
@Composable
private fun TextPrompt(a: Ask, onClose: () -> Unit) {
    val p = LocalPalette.current
    var v by remember { mutableStateOf(TextFieldValue(a.start, TextRange(a.start.lastIndexOf('/') + 1, a.start.length))) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    AlertDialog(
        onDismissRequest = onClose,
        containerColor = p.panel,
        title = { Text(a.title) },
        text = { OutlinedTextField(v, { v = it }, Modifier.fillMaxWidth().focusRequester(focus), singleLine = true, placeholder = if (a.blank) ({ Text("Untitled") }) else null) },
        confirmButton = { TextButton({ onClose(); if (a.blank || v.text.isNotBlank()) a.done(v.text) }) { Text(a.ok) } },
        dismissButton = { TextButton(onClose) { Text("Cancel", color = p.muted) } },
    )
}

@Composable
private fun LinksDialog(model: AppModel, hits: List<Hit>, onClose: () -> Unit) {
    val p = LocalPalette.current
    AlertDialog(
        onDismissRequest = onClose,
        containerColor = p.panel,
        title = { Text("Linked from") },
        text = {
            if (hits.isEmpty()) Text("No note links here yet.", color = p.muted)
            LazyColumn {
                items(hits) { h ->
                    Column(Modifier.fillMaxWidth().clickable { onClose(); model.files.firstOrNull { it.id == h.id }?.let(model::open) }.padding(vertical = 8.dp)) {
                        Text(h.path.removeSuffix(".md").removeSuffix(".canvas"), fontWeight = FontWeight.SemiBold)
                        for (l in h.lines.take(2)) Text(l.text.trim(), color = p.muted, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        },
        confirmButton = { TextButton(onClose) { Text("Close") } },
    )
}
