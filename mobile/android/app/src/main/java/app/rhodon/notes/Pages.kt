package app.rhodon.notes

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.PersistableBundle
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/** A page's scrolling body: full width on a phone, with room around the groups. */
@Composable
private fun PageBody(content: @Composable () -> Unit) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 12.dp).padding(bottom = 24.dp)) { content() }
}

@Composable
fun SettingsPage(model: AppModel, activity: MainActivity) {
    val p = LocalPalette.current
    var ask by remember { mutableStateOf<String?>(null) }
    var inviteCode by remember { mutableStateOf<String?>(null) }
    var lock by remember { mutableStateOf<Pair<Boolean, Boolean>?>(null) }
    var pinFor by remember { mutableStateOf<Boolean?>(null) }
    var updating by remember { mutableStateOf(false) }
    var updateMsg by remember { mutableStateOf("") }
    var backup by remember { mutableStateOf<Pair<Boolean, String?>?>(null) }
    LaunchedEffect(Unit) { model.act { model.lockState().let { lock = it.getBoolean("enabled") to it.getBoolean("biometric") } } }
    LaunchedEffect(Unit) { model.act { backup = model.backupState().let { (!it.isNull("dir")) to it.optString("last").ifEmpty { null } } } }
    Column {
        PageBar("Settings", { model.pages.removeLastOrNull() })
        PageBody {
            Section("Appearance")
            Group {
                SetRow("Theme", if (model.themeName == "system") "System" else model.themeName, Icons.palette, onClick = { model.pages.add(Page.Themes) }) {
                    Icon(Icons.chevron, null, tint = p.muted)
                }
                Divider()
                Toggle("Spell check", "Underline misspelled words while typing", model.spellcheck) { model.setSetting("spellcheck", it) }
                Toggle("Live preview", "Hide markdown marks except on the line being edited", model.live) { model.setSetting("live", it) }
            }
            Section("You")
            Group {
                SetRow("Name", model.userName.ifEmpty { "Not set" }.let { "$it, shown on your cursor to collaborators" }, onClick = { ask = "name" })
                Divider()
                SetRow("Icon", "Shown next to notes you are in") {
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for ((k, label) in listOf("raccoon" to "Raccoon", "fox" to "Fox")) {
                            val on = model.avatar == k
                            Text(
                                label,
                                Modifier.clip(RoundedCornerShape(8.dp)).background(if (on) p.accentBg else p.bg).border(1.dp, if (on) p.accent else p.line, RoundedCornerShape(8.dp))
                                    .clickable { model.setSetting("avatar", k) }.padding(horizontal = 12.dp, vertical = 7.dp),
                                fontSize = 14.sp,
                            )
                        }
                    }
                }
            }
            Section("Vault")
            Group {
                SetRow("Vaults", model.vaultName, Icons.vaults, onClick = { model.pages.add(Page.Vaults) }) { Icon(Icons.chevron, null, tint = p.muted) }
                Divider()
                SetRow("Invite someone", "Share this vault with another device or person", Icons.invite, onClick = { model.act { inviteCode = model.invite() } })
                Divider()
                SetRow("Trash", "Deleted notes kept on this device", Icons.delete, onClick = { model.pages.add(Page.Trash) }) { Icon(Icons.chevron, null, tint = p.muted) }
                Divider()
                Toggle("Daily copy", backup?.let { (on, last) -> if (on) "In Android/data/app.rhodon.notes/files/Backups${last?.let { ", last $it" } ?: ""}" else null } ?: "Once a day, keep every note as plain markdown on this phone", backup?.first == true, Icons.history) { on ->
                    model.act { model.setBackup(on); backup = model.backupState().let { (!it.isNull("dir")) to it.optString("last").ifEmpty { null } } }
                }
            }
            Section("Security")
            Group {
                val (on, bio) = lock ?: (false to false)
                Toggle("App lock", "Ask for a PIN when Rhodon opens or comes back after a minute away", on, Icons.lock) { want ->
                    if (want) pinFor = activity.canBiometric() else model.act { model.setLock(null, false); lock = false to false }
                }
                if (on) {
                    Divider()
                    SetRow("Change PIN", onClick = { pinFor = bio })
                    if (activity.canBiometric()) {
                        Divider()
                        Toggle("Fingerprint", "Unlock with your fingerprint instead of the PIN", bio) { b -> model.act { model.setBiometric(b); lock = true to b } }
                    }
                }
            }
            Section("Updates")
            Group {
                val news = model.news
                SetRow(
                    if (news.isEmpty()) "Up to date" else "${news.size} new ${if (news.size == 1) "change" else "changes"}",
                    updateMsg.ifEmpty { "Build ${BuildConfig.VERSION_CODE}, ${BuildConfig.COMMIT.take(7).ifEmpty { "dev" }}" },
                    Icons.download,
                    onClick = { model.act { updateMsg = "Checking..."; model.news = model.fetchNews(); updateMsg = "" } },
                )
                if (news.isNotEmpty()) {
                    Divider()
                    Column(Modifier.padding(horizontal = 16.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        for (n in news.take(12)) Text(n, color = p.muted, fontSize = 13.sp)
                    }
                    Divider()
                    SetRow(if (updating) "Downloading..." else "Update now", "Downloads the new version and opens the Android installer", onClick = {
                        if (!updating) model.act {
                            updating = true
                            try {
                                model.editor?.call("save")
                                install(activity, model.downloadUpdate())
                                updateMsg = "Confirm the install in the Android prompt"
                            } finally {
                                updating = false
                            }
                        }
                    })
                }
            }
        }
    }
    if (ask == "name") NameDialog(model) { ask = null }
    inviteCode?.let { InviteDialog(it) { inviteCode = null } }
    pinFor?.let { bio -> PinSetup(model, bio) { ok -> pinFor = null; if (ok) lock = true to bio } }
}

@Composable
private fun NameDialog(model: AppModel, onClose: () -> Unit) {
    var v by remember { mutableStateOf(model.userName) }
    AlertDialog(
        onDismissRequest = onClose, containerColor = LocalPalette.current.panel,
        title = { Text("Your name") },
        text = { OutlinedTextField(v, { v = it.take(40) }, singleLine = true) },
        confirmButton = { TextButton({ if (v.isNotBlank()) model.setSetting("name", v.trim()); onClose() }) { Text("Save") } },
        dismissButton = { TextButton(onClose) { Text("Cancel") } },
    )
}

/** The invite holds the vault's key: copied as sensitive, so the clipboard preview hides it. */
@Composable
private fun InviteDialog(code: String, onClose: () -> Unit) {
    val p = LocalPalette.current
    val context = LocalContext.current
    AlertDialog(
        onDismissRequest = onClose, containerColor = p.panel,
        title = { Text("Invite someone") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Anyone with this code can read and edit every note in the vault. Send it over a private channel.", color = p.muted)
                Text(code, Modifier.clip(RoundedCornerShape(8.dp)).background(p.bg).padding(10.dp), fontFamily = FontFamily.Monospace, fontSize = 11.sp, maxLines = 4, overflow = TextOverflow.Ellipsis)
            }
        },
        confirmButton = {
            TextButton({
                val clip = ClipData.newPlainText("Rhodon invite", code)
                clip.description.extras = PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
                context.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
                onClose()
            }) { Text("Copy") }
        },
        dismissButton = {
            TextButton({
                context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, code), "Send invite"))
                onClose()
            }) { Text("Share") }
        },
    )
}

/** Choose a PIN twice; it is stored salted and hashed by the core. */
@Composable
private fun PinSetup(model: AppModel, biometric: Boolean, onDone: (Boolean) -> Unit) {
    val p = LocalPalette.current
    var first by remember { mutableStateOf<String?>(null) }
    var v by remember { mutableStateOf("") }
    var err by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = { onDone(false) }, containerColor = p.panel,
        title = { Text(if (first == null) "Choose a PIN" else "Repeat the PIN") },
        text = {
            Column {
                OutlinedTextField(
                    v, { v = it.filter(Char::isDigit).take(12) }, singleLine = true,
                    visualTransformation = PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
                )
                if (err.isNotEmpty()) Text(err, color = p.red, fontSize = 13.sp)
            }
        },
        confirmButton = {
            TextButton({
                when {
                    v.length < 4 -> err = "Use at least 4 digits"
                    first == null -> { first = v; v = ""; err = "" }
                    first != v -> { first = null; v = ""; err = "The PINs did not match" }
                    else -> model.act { model.setLock(v, biometric); model.toast("App lock is on"); onDone(true) }
                }
            }) { Text(if (first == null) "Next" else "Turn on") }
        },
        dismissButton = { TextButton({ onDone(false) }) { Text("Cancel") } },
    )
}

/** Every theme, as cards in its own colours, grouped dark to light; tapping one applies it. */
@Composable
fun ThemesPage(model: AppModel) {
    val p = LocalPalette.current
    val context = LocalContext.current
    var q by remember { mutableStateOf("") }
    var kind by remember { mutableStateOf("all") }
    val all = remember { Themes.load(context).entries.sortedBy { lum(it.value[0]) } }
    Column {
        PageBar("Theme", { model.pages.removeLastOrNull() })
        Row(Modifier.padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(q, { q = it }, Modifier.weight(1f), placeholder = { Text("Search themes") }, singleLine = true, leadingIcon = { Icon(Icons.search, null) })
        }
        Row(Modifier.padding(12.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for (k in listOf("all", "dark", "mid", "light")) {
                val on = kind == k
                Text(
                    k.replaceFirstChar { it.uppercase() },
                    Modifier.clip(RoundedCornerShape(8.dp)).background(if (on) p.accentBg else p.panel).border(1.dp, if (on) p.accent else p.line, RoundedCornerShape(8.dp))
                        .clickable { kind = k }.padding(horizontal = 14.dp, vertical = 7.dp),
                    fontSize = 14.sp,
                )
            }
        }
        val shown = all.filter { (n, c) -> (q.isBlank() || n.contains(q.trim(), true)) && (kind == "all" || tierOf(c[0]) == kind) }
        LazyColumn(Modifier.fillMaxSize().padding(horizontal = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (q.isBlank() || "system".contains(q.trim(), true)) item { ThemeCard("System", model.themeColors("system"), model.themeName == "system") { model.setTheme("system") } }
            items(shown, key = { it.key }) { (name, colors) -> ThemeCard(name, colors, model.themeName == name) { model.setTheme(name) } }
            item { Spacer(Modifier.height(24.dp)) }
        }
    }
}

@Composable
private fun ThemeCard(name: String, c: ThemeColors, on: Boolean, onClick: () -> Unit) {
    val p = LocalPalette.current
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(c[0])
            .border(if (on) 2.dp else 1.dp, if (on) p.accent else mix(c[0], c[1], 0.15f), RoundedCornerShape(12.dp))
            .clickable(onClick = onClick).padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(name, Modifier.weight(1f), color = c[1], fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            for (i in 4..8) Box(Modifier.size(11.dp).clip(RoundedCornerShape(50)).background(c[i]))
        }
        if (on) {
            Spacer(Modifier.width(10.dp))
            Icon(Icons.check, "Current", Modifier.size(18.dp), tint = c[1])
        }
    }
}

@Composable
fun VaultsPage(model: AppModel) {
    val p = LocalPalette.current
    var vaults by remember { mutableStateOf<List<VaultRow>>(emptyList()) }
    LaunchedEffect(Unit) { model.act { vaults = model.vaults() } }
    Column {
        PageBar("Vaults", { model.pages.removeLastOrNull() })
        PageBody {
            Group {
                vaults.forEachIndexed { i, v ->
                    if (i > 0) Divider()
                    SetRow(
                        v.name, if (v.missing) "Folder missing" else v.path, Icons.vaults,
                        titleColor = if (v.missing) p.muted else p.fg,
                        onClick = { if (!v.active && !v.missing) model.switchVault(v.path) },
                    ) { if (v.active) Pill("Open", p.accent, p.accentBg) }
                }
            }
            Spacer(Modifier.height(16.dp))
            Group { SetRow("New vault or join one", "Start empty, or paste an invite from another device", Icons.add, onClick = { model.pages.add(Page.NewVault) }) }
        }
    }
}

@Composable
fun TrashPage(model: AppModel) {
    val p = LocalPalette.current
    var items by remember { mutableStateOf<List<Trashed>?>(null) }
    var confirm by remember { mutableStateOf(false) }
    fun load() = model.act { items = model.trash().sortedByDescending { it.deletedAt } }
    LaunchedEffect(Unit) { load() }
    Column {
        PageBar("Trash", { model.pages.removeLastOrNull() }) {
            if (!items.isNullOrEmpty()) TextButton({ confirm = true }) { Text("Empty", color = p.red) }
        }
        PageBody {
            Text("Notes deleted on this device. Deleting still removes them for everyone; restoring brings them back everywhere.", Modifier.padding(horizontal = 6.dp, vertical = 8.dp), color = p.muted, fontSize = 13.sp)
            val list = items ?: return@PageBody
            if (list.isEmpty()) Text("The trash is empty.", Modifier.padding(6.dp), color = p.muted)
            else Group {
                list.forEachIndexed { i, t ->
                    if (i > 0) Divider()
                    SetRow(t.path.removeSuffix(".md"), DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(t.deletedAt * 1000))) {
                        TextButton({ model.act { model.call("restore_trash", org.json.JSONObject().put("key", t.key)); model.refreshFiles(); load(); model.toast("Restored ${t.path.removeSuffix(".md")}") } }) { Text("Restore") }
                        IconBtn(Icons.delete, "Delete forever", tint = p.muted) { model.act { model.call("purge_trash", org.json.JSONObject().put("key", t.key)); load() } }
                    }
                }
            }
        }
    }
    if (confirm) AlertDialog(
        onDismissRequest = { confirm = false }, containerColor = p.panel,
        title = { Text("Empty the trash?") }, text = { Text("These notes can no longer be restored on this device.") },
        confirmButton = { TextButton({ confirm = false; model.act { model.call("empty_trash"); load() } }) { Text("Empty", color = p.red) } },
        dismissButton = { TextButton({ confirm = false }) { Text("Cancel") } },
    )
}

@Composable
fun SearchPage(model: AppModel) {
    val p = LocalPalette.current
    var q by remember { mutableStateOf("") }
    var hits by remember { mutableStateOf<List<Hit>>(emptyList()) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    LaunchedEffect(q) {
        delay(150)
        hits = if (q.isBlank()) emptyList() else try { model.search(q.trim()) } catch (e: Exception) { emptyList() }
    }
    Column {
        Row(Modifier.padding(4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconBtn(Icons.back, "Back") { model.pages.removeLastOrNull() }
            OutlinedTextField(q, { q = it }, Modifier.weight(1f).padding(end = 8.dp).focusRequester(focus), placeholder = { Text("Search notes") }, singleLine = true)
        }
        // note names first, then text matches
        val names = if (q.isBlank()) emptyList() else model.files.filter { it.name.contains(q.trim(), true) }
        LazyColumn(Modifier.fillMaxSize().padding(horizontal = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(names, key = { "n" + it.id }) { f ->
                Panel(Modifier.fillMaxWidth().clickable { model.open(f) }) {
                    SetRow(f.name, f.dir.ifEmpty { null }, Icons.note)
                }
            }
            items(hits.filter { h -> names.none { it.id == h.id } }, key = { "h" + it.id }) { h ->
                Panel(Modifier.fillMaxWidth().clickable { model.files.firstOrNull { it.id == h.id }?.let(model::open) }) {
                    Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(h.path.removeSuffix(".md"), Modifier.weight(1f), fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Pill("${h.count}", p.muted, p.bg)
                        }
                        for (l in h.lines.take(3)) Text(l.text.trim(), color = p.muted, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            if (q.isNotBlank() && names.isEmpty() && hits.isEmpty()) item { Text("No match", Modifier.padding(8.dp), color = p.muted) }
        }
    }
}

/** Create a vault or join one with an invite; the first screen when there is no vault yet. */
@Composable
fun VaultForm(model: AppModel, first: Boolean) {
    val p = LocalPalette.current
    val scope = rememberCoroutineScope()
    var join by remember { mutableStateOf(false) }
    var name by remember { mutableStateOf("Notes") }
    var invite by remember { mutableStateOf("") }
    var err by remember { mutableStateOf(if (first) model.welcomeError else "") }
    var busy by remember { mutableStateOf(false) }
    LaunchedEffect(invite) { if (join && invite.isNotBlank()) model.inviteName(invite)?.let { name = it } }
    Column {
        if (first) Text("Rhodon", Modifier.padding(start = 20.dp, top = 24.dp, bottom = 4.dp), fontSize = 28.sp, fontWeight = FontWeight.Bold)
        else PageBar("New vault", { model.pages.removeLastOrNull() })
        PageBody {
            if (first) Text("Notes that sync between your devices, end-to-end encrypted.", Modifier.padding(horizontal = 8.dp, vertical = 8.dp), color = p.muted)
            Row(Modifier.padding(vertical = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((j, label) in listOf(false to "New vault", true to "Join with invite")) {
                    val on = join == j
                    Text(
                        label,
                        Modifier.clip(RoundedCornerShape(10.dp)).background(if (on) p.accentBg else p.panel).border(1.dp, if (on) p.accent else p.line, RoundedCornerShape(10.dp))
                            .clickable { join = j }.padding(horizontal = 16.dp, vertical = 10.dp),
                    )
                }
            }
            if (join) OutlinedTextField(
                invite, { invite = it }, Modifier.fillMaxWidth(), label = { Text("Invite") }, minLines = 3,
                textStyle = androidx.compose.ui.text.TextStyle(fontFamily = FontFamily.Monospace, fontSize = 12.sp),
            )
            Spacer(Modifier.height(10.dp))
            OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(), label = { Text("Vault name") }, singleLine = true, keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done))
            Spacer(Modifier.height(16.dp))
            Button(
                {
                    busy = true
                    err = ""
                    scope.launch {
                        try {
                            model.makeVault(name.trim(), if (join) invite else null)
                        } catch (e: Exception) {
                            err = e.message ?: "failed"
                        }
                        busy = false
                    }
                },
                Modifier.fillMaxWidth().height(50.dp),
                enabled = !busy && name.isNotBlank() && (!join || invite.isNotBlank()),
                shape = RoundedCornerShape(12.dp),
                colors = ButtonDefaults.buttonColors(containerColor = p.accent, contentColor = p.onAccent),
            ) { Text(if (busy) "Opening..." else if (join) "Join vault" else "Create vault", fontWeight = FontWeight.SemiBold) }
            if (err.isNotEmpty()) Text(err, Modifier.padding(top = 12.dp), color = p.red)
        }
    }
}

@Composable
fun LockScreen(model: AppModel, activity: MainActivity) {
    val p = LocalPalette.current
    var pin by remember { mutableStateOf("") }
    var err by remember { mutableStateOf("") }
    var bio by remember { mutableStateOf(false) }
    val focus = remember { FocusRequester() }
    fun tryBio() = activity.biometric { model.locked = false }
    LaunchedEffect(Unit) {
        bio = model.lockState().getBoolean("biometric") && activity.canBiometric()
        if (bio) tryBio() else focus.requestFocus()
    }
    fun go() = model.act {
        try {
            if (model.checkPin(pin)) model.locked = false else err = "Wrong PIN"
        } catch (e: Exception) {
            err = e.message ?: "failed"
        }
        pin = ""
    }
    Box(Modifier.fillMaxSize().background(p.crust).clickable(enabled = false) {}, contentAlignment = Alignment.Center) {
        Panel(Modifier.padding(24.dp).fillMaxWidth()) {
            Column(Modifier.padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(14.dp)) {
                Icon(Icons.lock, null, Modifier.size(32.dp), tint = p.accent)
                Text("Rhodon is locked", fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                OutlinedTextField(
                    pin, { pin = it.filter(Char::isDigit).take(12); err = "" }, Modifier.focusRequester(focus), singleLine = true, placeholder = { Text("PIN") },
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { go() }),
                )
                if (err.isNotEmpty()) Text(err, color = p.red, fontSize = 13.sp)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (bio) TextButton({ tryBio() }) { Text("Use fingerprint") }
                    Button({ go() }, colors = ButtonDefaults.buttonColors(containerColor = p.accent, contentColor = p.onAccent)) { Text("Unlock") }
                }
            }
        }
    }
}

/** Earlier versions of a note kept on this phone; restoring one syncs like an edit. */
@Composable
fun HistoryPage(model: AppModel) {
    val p = LocalPalette.current
    val f = model.historyOf ?: return
    var versions by remember { mutableStateOf<List<Version>?>(null) }
    var open by remember { mutableStateOf<Long?>(null) }
    var text by remember { mutableStateOf("") }
    val fmt = remember { DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT) }
    LaunchedEffect(f.id) { model.act { versions = model.history(f.id) } }
    Column {
        PageBar("History of ${f.name}", { model.pages.removeLastOrNull() })
        PageBody {
            val list = versions ?: return@PageBody
            if (list.isEmpty()) Text("No versions yet. A version is kept at most every ten minutes while the note changes.", Modifier.padding(6.dp), color = p.muted)
            else Group {
                list.forEachIndexed { i, v ->
                    if (i > 0) Divider()
                    SetRow(fmt.format(Date(v.ts * 1000)), "${v.size} bytes" + if (i == 0) ", current" else "", onClick = {
                        model.act { open = if (open == v.ts) null else v.ts; if (open != null) text = model.versionText(f.id, v.ts) }
                    }) {
                        if (i > 0) TextButton({
                            model.act {
                                model.restoreVersion(f.id, v.ts)
                                model.pages.removeLastOrNull()
                                model.toast("Restored the version from ${fmt.format(Date(v.ts * 1000))}")
                            }
                        }) { Text("Restore") }
                    }
                    if (open == v.ts) Text(
                        text, Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp).clip(RoundedCornerShape(8.dp)).background(p.bg).padding(12.dp),
                        fontFamily = FontFamily.Monospace, fontSize = 13.sp,
                    )
                }
            }
        }
    }
}
