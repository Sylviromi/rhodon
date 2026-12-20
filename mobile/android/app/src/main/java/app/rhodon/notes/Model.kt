package app.rhodon.notes

import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

enum class Screen { Loading, Welcome, Main }

/** Full-screen pages that slide over the editor, which stays loaded underneath. */
/** The id the page reports while the vault's calendar is shown instead of a note. */
const val CALENDAR = "calendar"

enum class Page { Settings, Themes, Vaults, Trash, Search, NewVault, History }

data class NoteFile(val id: String, val path: String) {
    /** A whiteboard (.canvas) opens in the page's board view instead of the editor. */
    val board get() = path.endsWith(".canvas")
    val ext get() = if (board) ".canvas" else ".md"
    val name get() = path.substringAfterLast('/').removeSuffix(ext)
    val dir get() = path.substringBeforeLast('/', "")
}

data class Loose(val uri: Uri, val name: String)
data class Line(val n: Int, val text: String)
data class Hit(val id: String, val path: String, val lines: List<Line>, val count: Int)
data class Trashed(val key: String, val path: String, val deletedAt: Long)
data class Version(val ts: Long, val size: Long)
data class VaultRow(val name: String, val path: String, val active: Boolean, val missing: Boolean)
data class Toast(val text: String, val error: Boolean = false, val action: Pair<String, () -> Unit>? = null)

/** A JSON string literal's text. */
fun unquote(json: String): String = JSONArray("[$json]").getString(0)

/** The app's state and every action on it. Lives as long as the process (see [Rhodon]). */
class AppModel(private val app: Rhodon) {
    val core get() = app.core
    private val prefs = app.getSharedPreferences("rhodon", 0)
    private val scope = MainScope()
    var editor: Editor? = null

    var screen by mutableStateOf(Screen.Loading)
    val pages = mutableStateListOf<Page>()
    var welcomeError by mutableStateOf("")
    var vaultPath by mutableStateOf("")
    var files by mutableStateOf(listOf<NoteFile>())
    var dirs by mutableStateOf(listOf<String>())
    /** "on", "wait", "local" or "off", with the reason when offline. */
    var net by mutableStateOf("wait")
    var netMsg by mutableStateOf("")
    var noteId by mutableStateOf("")
    var title by mutableStateOf("")
    var preview by mutableStateOf(false)
    var loose by mutableStateOf<Loose?>(null)
    var locked by mutableStateOf(false)
    var toast by mutableStateOf<Toast?>(null)
    var drawerOpen by mutableStateOf(false)
    /** Folders shown open in the drawer. */
    var openDirs by mutableStateOf(prefs.getStringSet("open", emptySet())!!.toSet())

    fun toggleDir(d: String) {
        openDirs = if (d in openDirs) openDirs - d else openDirs + d
        prefs.edit().putStringSet("open", openDirs).apply()
    }

    /** The page answered ready since it last loaded. */
    var ready = false
    /** Text shared into the app, kept until the editor can take it. */
    var pendingShare: Pair<String, String>? = null
        set(v) {
            field = v
            deliverShare()
        }

    private fun deliverShare() {
        val (text, subject) = pendingShare ?: return
        if (!ready || screen != Screen.Main) return
        pendingShare = null
        share(text, subject)
    }

    // settings; the theme is kept here so the first frame already has its colours,
    // the rest lives in the page's localStorage like on the desktop
    var themeName by mutableStateOf(prefs.getString("theme", "system")!!)
    var systemDark by mutableStateOf(true)
    var spellcheck by mutableStateOf(true)
    var live by mutableStateOf(true)
    var avatar by mutableStateOf("raccoon")
    var userName by mutableStateOf("")

    val vaultName get() = vaultPath.substringAfterLast('/')

    fun themeColors(name: String = themeName): ThemeColors =
        Themes.load(app)[name] ?: Themes.system(app, systemDark)

    val palette: Palette get() = palette(themeColors())

    /** One session command on the Rust core, off the main thread. */
    suspend fun call(cmd: String, args: JSONObject = JSONObject()): String = withContext(Dispatchers.IO) { core.call(cmd, args.toString()) }

    /** Run an action; a failure shows as a toast. */
    fun act(block: suspend () -> Unit): Job = scope.launch {
        try {
            block()
        } catch (e: Exception) {
            toast(e.message ?: "Something went wrong", error = true)
        }
    }

    fun toast(text: String, error: Boolean = false, action: Pair<String, () -> Unit>? = null) {
        toast = Toast(text, error, action)
    }

    fun start() = act {
        locked = JSONObject(call("lock_state")).getBoolean("enabled")
        val st = JSONObject(call("app_state"))
        val vault = st.optJSONObject("vault")
        if (vault == null) {
            welcomeError = st.optJSONObject("error")?.optString("message") ?: ""
            screen = Screen.Welcome
        } else {
            vaultPath = vault.getString("path")
            if (vault.isNull("server")) net = "local"
            refreshFiles()
            screen = Screen.Main
        }
        checkUpdate()
    }

    suspend fun refreshFiles() {
        val list = JSONArray(call("list_files"))
        files = (0 until list.length()).map { list.getJSONObject(it) }.map { NoteFile(it.getString("id"), it.getString("path")) }.sortedBy { it.path.lowercase() }
        val d = JSONArray(call("list_dirs"))
        dirs = (0 until d.length()).map { d.getString(it) }
    }

    private var filesJob: Job? = null

    fun onEvent(name: String, payload: String) {
        editor?.js("window.__rhEvent&&__rhEvent(${JSONObject.quote(name)},$payload)")
        when (name) {
            "net" -> JSONObject(payload).let {
                net = if (it.getString("state") == "online") "on" else "off"
                netMsg = it.optString("msg")
            }
            "doc-update" -> if (JSONObject(payload).getString("id") == "manifest") {
                // a burst of manifest changes (an import, a sync after days offline) reloads the list once
                filesJob?.cancel()
                filesJob = act { delay(150); refreshFiles() }
            }
        }
    }

    // ---- the editor ----

    fun noteShown(id: String, text: String) {
        noteId = id
        title = text
    }

    /** The page loaded: hand it the settings that live on this side, and read the ones it keeps. */
    fun editorReady() {
        val e = editor ?: return
        ready = true
        e.web.evaluateJavascript("JSON.stringify({s: JSON.parse(localStorage.getItem('settings') || '{}'), name: localStorage.getItem('name')})") { raw ->
            val o = JSONObject(unquote(raw))
            val s = o.getJSONObject("s")
            spellcheck = s.optBoolean("spellcheck", true)
            live = s.optBoolean("live", true)
            avatar = s.optString("avatar", "raccoon")
            userName = o.optString("name")
            if (!prefs.contains("theme") && s.has("theme")) setTheme(s.getString("theme"))
        }
        e.call("systemColors", Themes.system(app, systemDark).map { it.hex() })
        e.call("setting", "theme", themeName)
        e.call("preview", preview)
        deliverShare()
        pendingCalendar?.let { pendingCalendar = null; openCalendar(it.ifEmpty { null }) }
    }

    fun open(f: NoteFile) {
        drawerOpen = false
        pages.clear()
        editor?.call("open", f.id)
    }

    private var pendingCalendar: String? = null

    /** The calendar in place of the note, on `date`'s month when given; waits for the page if it is still loading. */
    fun openCalendar(date: String? = null) {
        drawerOpen = false
        pages.clear()
        preview = false // the page leaves the rendered view to show the calendar
        if (!ready) { pendingCalendar = date ?: ""; return }
        editor?.call("calendar", date)
    }

    fun showPreview(on: Boolean) {
        preview = on
        editor?.call("preview", on)
    }

    fun format(cmd: String) = editor?.call("format", cmd)

    fun setTheme(name: String) {
        themeName = name
        prefs.edit().putString("theme", name).apply()
        editor?.call("setting", "theme", name)
    }

    fun systemDarkChanged(dark: Boolean) {
        systemDark = dark
        editor?.call("systemColors", Themes.system(app, dark).map { it.hex() })
    }

    fun setSetting(key: String, value: Any) {
        when (key) {
            "spellcheck" -> spellcheck = value as Boolean
            "live" -> live = value as Boolean
            "avatar" -> avatar = value as String
            "name" -> userName = value as String
        }
        editor?.call("setting", key, value)
    }

    // ---- notes and folders ----

    private fun uniquePath(dir: String, name: String, ext: String = ".md"): String {
        val taken = files.map { it.path.lowercase() }.toSet()
        val base = if (dir.isEmpty()) name else "$dir/$name"
        var n = 1
        var p = "$base$ext"
        while (p.lowercase() in taken) p = "$base ${++n}$ext"
        return p
    }

    /** A new note or whiteboard named [name]; left empty it is Untitled, a taken name gets a number. */
    fun newNote(dir: String = "", ext: String = ".md", name: String = "") = act {
        val base = name.trim().removeSuffix(ext).trim('/').ifEmpty { "Untitled" }
        val id = unquote(call("create_file", JSONObject().put("path", uniquePath(dir, base, ext))))
        refreshFiles()
        files.firstOrNull { it.id == id }?.let { open(it) }
    }

    fun newFolder(path: String) = act {
        call("create_dir", JSONObject().put("path", path.trim('/')))
        refreshFiles()
    }

    /** Renames within the current folder; drag the row in the drawer to move it to another folder. */
    fun rename(f: NoteFile, typed: String) = act {
        val name = typed.trim().removeSuffix(f.ext).substringAfterLast('/')
        if (name.isEmpty()) return@act
        val path = (if (f.dir.isEmpty()) name else "${f.dir}/$name") + f.ext
        if (path != f.path) call("rename_file", JSONObject().put("id", f.id).put("path", path))
        refreshFiles()
    }

    /** Moves a note into [destDir], dragged there in the drawer; keeps its name. */
    fun move(f: NoteFile, destDir: String) = act {
        val path = (if (destDir.isEmpty()) f.name else "$destDir/${f.name}") + f.ext
        if (path != f.path) call("rename_file", JSONObject().put("id", f.id).put("path", path))
        refreshFiles()
    }

    fun renameDir(from: String, typed: String) = act {
        val name = typed.trim('/').substringAfterLast('/')
        if (name.isEmpty()) return@act
        val parent = from.substringBeforeLast('/', "")
        val to = if (parent.isEmpty()) name else "$parent/$name"
        if (to != from) call("rename_dir", JSONObject().put("from", from).put("to", to))
        refreshFiles()
    }

    /** Moves a folder into [destParent], dragged there in the drawer; keeps its name. */
    fun moveDir(from: String, destParent: String) = act {
        val name = from.substringAfterLast('/')
        val to = if (destParent.isEmpty()) name else "$destParent/$name"
        if (to != from) call("rename_dir", JSONObject().put("from", from).put("to", to))
        refreshFiles()
    }

    /** Delete, then offer Undo: what went to the trash comes back. */
    private suspend fun deleteWithUndo(cmd: String, args: JSONObject, label: String) {
        val before = trash().map { it.key }.toSet()
        call(cmd, args)
        refreshFiles()
        val keys = trash().map { it.key }.filter { it !in before }
        if (keys.isEmpty()) return
        toast("Deleted $label", action = "Undo" to {
            act {
                for (k in keys) call("restore_trash", JSONObject().put("key", k))
                refreshFiles()
            }
        })
    }

    fun delete(f: NoteFile) = act { deleteWithUndo("delete_file", JSONObject().put("id", f.id), f.name) }
    fun deleteDir(d: String) = act { deleteWithUndo("delete_dir", JSONObject().put("path", d), d) }

    suspend fun search(q: String): List<Hit> {
        val a = JSONArray(call("search", JSONObject().put("q", q)))
        return (0 until a.length()).map { a.getJSONObject(it) }.map { h ->
            val l = h.getJSONArray("lines")
            Hit(h.getString("id"), h.getString("path"), (0 until l.length()).map { l.getJSONObject(it) }.map { Line(it.getInt("n"), it.getString("t")) }, h.getInt("count"))
        }
    }

    suspend fun backlinks(): List<Hit> {
        val path = files.firstOrNull { it.id == noteId }?.path ?: return emptyList()
        val a = JSONArray(call("backlinks", JSONObject().put("path", path)))
        return (0 until a.length()).map { a.getJSONObject(it) }.map { h ->
            val l = h.getJSONArray("lines")
            Hit(h.getString("id"), h.getString("path"), (0 until l.length()).map { l.getJSONObject(it) }.map { Line(it.getInt("n"), it.getString("t")) }, l.length())
        }
    }

    suspend fun trash(): List<Trashed> {
        val a = JSONArray(call("list_trash"))
        return (0 until a.length()).map { a.getJSONObject(it) }.map { Trashed(it.getString("key"), it.getString("path"), it.getLong("deleted_at")) }
    }

    // ---- history and backups ----

    /** The note whose history the History page shows. */
    var historyOf by mutableStateOf<NoteFile?>(null)

    fun showHistory(f: NoteFile) {
        historyOf = f
        pages.add(Page.History)
    }

    suspend fun history(id: String): List<Version> {
        val a = JSONArray(call("history", JSONObject().put("id", id)))
        return (0 until a.length()).map { a.getJSONObject(it) }.map { Version(it.getLong("ts"), it.getLong("size")) }
    }

    suspend fun versionText(id: String, ts: Long): String = unquote(call("version_text", JSONObject().put("id", id).put("ts", ts)))

    suspend fun restoreVersion(id: String, ts: Long) {
        call("restore_version", JSONObject().put("id", id).put("ts", ts))
    }

    /** The daily copy goes to the app's own folder on shared storage (Android/data/app.rhodon.notes/files/Backups). */
    val backupDir: String get() = (app.getExternalFilesDir("Backups") ?: File(app.filesDir, "Backups")).absolutePath

    suspend fun backupState(): JSONObject = JSONObject(call("backup_state"))

    suspend fun setBackup(on: Boolean) {
        call("set_backup", JSONObject().put("dir", if (on) backupDir else JSONObject.NULL))
    }

    // ---- vaults ----

    suspend fun vaults(): List<VaultRow> {
        val a = JSONArray(call("list_vaults"))
        return (0 until a.length()).map { a.getJSONObject(it) }.map {
            VaultRow(it.optString("name"), it.getString("path"), it.getBoolean("active"), it.getBoolean("missing"))
        }
    }

    /** Create a vault, or join one when an invite is given; the editor then loads it. */
    suspend fun makeVault(name: String, invite: String?) {
        val main = unquote(call("default_dir"))
        val args = JSONObject().put("main", main).put("name", name)
        if (invite.isNullOrBlank()) call("create_vault", args) else call("join_vault", args.put("invite", invite.trim()))
        vaultOpened()
    }

    fun switchVault(path: String) = act {
        call("switch_vault", JSONObject().put("path", path))
        vaultOpened()
    }

    private suspend fun vaultOpened() {
        val st = JSONObject(call("app_state"))
        vaultPath = st.getJSONObject("vault").getString("path")
        net = "wait"
        noteId = ""
        title = ""
        pages.clear()
        refreshFiles()
        if (screen == Screen.Main) editor?.reload() else screen = Screen.Main
    }

    suspend fun inviteName(invite: String): String? =
        call("invite_name", JSONObject().put("invite", invite.trim())).let { if (it == "null") null else unquote(it) }

    suspend fun invite(): String = unquote(call("invite"))

    // ---- files from other apps ----

    fun openLoose(uri: Uri, name: String) {
        loose = Loose(uri, name)
        drawerOpen = false
        pages.clear()
        noteId = ""
        title = name
        editor?.reload()
    }

    fun closeLoose() {
        loose = null
        editor?.reload()
    }

    fun readLoose(): String = app.contentResolver.openInputStream(loose!!.uri)!!.bufferedReader().use { it.readText() }

    fun writeLoose(text: String) {
        val out = app.contentResolver.openOutputStream(loose!!.uri, "wt") ?: throw IllegalStateException("the app that shared this file does not allow saving")
        out.bufferedWriter().use { it.write(text) }
    }

    /** Text or a link shared into Rhodon becomes a new note at the top of the vault. */
    fun share(text: String, subject: String) {
        if (screen != Screen.Main || loose != null) {
            toast("Open a vault to save shared text", error = true)
            return
        }
        editor?.call("share", text, subject)
    }

    // ---- lock ----

    suspend fun checkPin(pin: String): Boolean = call("check_pin", JSONObject().put("pin", pin)) == "true"

    suspend fun lockState(): JSONObject = JSONObject(call("lock_state"))

    suspend fun setLock(pin: String?, biometric: Boolean) {
        call("set_lock", JSONObject().put("pin", pin ?: JSONObject.NULL).put("biometric", biometric))
    }

    suspend fun setBiometric(on: Boolean) {
        call("set_lock_biometric", JSONObject().put("on", on))
    }

    private var hiddenAt = 0L

    fun hidden() {
        hiddenAt = System.currentTimeMillis()
        editor?.call("save")
        act { withContext(Dispatchers.IO) { core.flush() } }
    }

    /** Back after more than a minute away: lock again if the lock is on. */
    fun shown() {
        if (hiddenAt != 0L && System.currentTimeMillis() - hiddenAt > 60_000) act { if (lockState().getBoolean("enabled")) locked = true }
        // phones keep the app alive for days, so look for updates again on return, at most hourly
        if (System.currentTimeMillis() - lastUpdateCheck > 3_600_000) checkUpdate()
    }

    // ---- updates: scripts/release-android.sh puts rhodon.apk and build.json on the sync server ----

    private var lastUpdateCheck = 0L
    /** The newer build the update server has, if any. */
    var updateBuild by mutableStateOf<Long?>(null)
    var updateText by mutableStateOf("")
    var updating by mutableStateOf(false)
    /** Download progress 0..1 while updating; null when the size is unknown or nothing is downloading. */
    var updateProgress by mutableStateOf<Float?>(null)
    private var offerSha = ""

    private fun open(path: String): HttpURLConnection {
        val c = URL("http://${core.serverHost()}$path").openConnection() as HttpURLConnection
        c.connectTimeout = 15_000
        c.readTimeout = 20_000
        if (c.responseCode != 200) { c.disconnect(); throw IllegalStateException("update server: HTTP ${c.responseCode}") }
        return c
    }

    /** Ask the update server for a build newer than this one; throws when it cannot be reached. */
    suspend fun fetchUpdate() = withContext(Dispatchers.IO) {
        lastUpdateCheck = System.currentTimeMillis()
        val c = open("/app/build.json")
        val offer = try { JSONObject(c.inputStream.use { String(it.readBytes()) }) } finally { c.disconnect() }
        val build = offer.getLong("build")
        withContext(Dispatchers.Main) {
            offerSha = offer.getString("sha256")
            updateBuild = build.takeIf { it > BuildConfig.VERSION_CODE }
            if (updateBuild != null && !updating) updateText = "A new version of the app is available (build $build)."
        }
    }

    // being offline is not worth a toast here; Settings shows it
    fun checkUpdate() = scope.launch { try { fetchUpdate() } catch (e: Exception) { lastUpdateCheck = 0 } }

    /** Download the offered build with progress, check its sha256 and hand it to Android's installer. */
    fun installUpdate(context: android.content.Context) {
        if (updating) return
        updating = true
        updateText = "Connecting to the update server..."
        editor?.call("save")
        scope.launch {
            try {
                val f = withContext(Dispatchers.IO) {
                    val c = open("/app/rhodon.apk")
                    val total = c.contentLengthLong
                    val sha = java.security.MessageDigest.getInstance("SHA-256")
                    val f = File(app.cacheDir, "update.apk")
                    try {
                        c.inputStream.use { input ->
                            f.outputStream().use { out ->
                                val buf = ByteArray(64 * 1024)
                                var read = 0L
                                var shown = 0L
                                while (true) {
                                    val n = input.read(buf)
                                    if (n < 0) break
                                    out.write(buf, 0, n); sha.update(buf, 0, n); read += n
                                    if (read - shown > 256 * 1024) {
                                        shown = read
                                        val mb = { b: Long -> "%.1f".format(b / 1048576.0) }
                                        val text = if (total > 0) "Downloading... ${mb(read)} / ${mb(total)} MB" else "Downloading... ${mb(read)} MB"
                                        withContext(Dispatchers.Main) { updateText = text; updateProgress = if (total > 0) read.toFloat() / total else null }
                                    }
                                }
                            }
                        }
                    } finally { c.disconnect() }
                    if (sha.digest().joinToString("") { "%02x".format(it) } != offerSha) throw IllegalStateException("the download is corrupt; try again")
                    f
                }
                updateText = "Downloaded. Confirm the install in the dialog."
                install(context, f)
            } catch (e: Exception) {
                updateText = "Update failed: ${e.message}"
            } finally {
                updating = false
                updateProgress = null
            }
        }
    }
}
