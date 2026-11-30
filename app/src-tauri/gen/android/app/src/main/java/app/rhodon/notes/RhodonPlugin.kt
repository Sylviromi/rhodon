package app.rhodon.notes

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.WebView
import androidx.core.content.FileProvider
import androidx.core.view.WindowInsetsControllerCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class PathArgs {
  lateinit var path: String
}

@InvokeArg
class BarArgs {
  lateinit var color: String
  var dark: Boolean = false
}

@InvokeArg
class UriArgs {
  lateinit var uri: String
  var text: String? = null
}

// Android glue: installing updates, text shared into Rhodon, and .md files opened from other apps.
@TauriPlugin
class RhodonPlugin(private val activity: Activity) : Plugin(activity) {
  // the last share or open request, until the page takes it
  private var pending: JSObject? = null

  override fun load(webView: WebView) {
    web = webView
    remember(activity.intent)
  }

  companion object {
    private var web: WebView? = null
    private var insets = JSObject()

    // bar sizes in CSS pixels; pushed to the page when they change (rotation, keyboard), and returned by setBars at startup
    fun setInsets(top: Int, bottom: Int, left: Int, right: Int, density: Float) {
      insets = JSObject().apply { put("top", top / density); put("bottom", bottom / density); put("left", left / density); put("right", right / density) }
      val js = "(s=>{s.setProperty('--sat','${top / density}px');s.setProperty('--sab','${bottom / density}px');s.setProperty('--sal','${left / density}px');s.setProperty('--sar','${right / density}px')})(document.documentElement.style)"
      web?.post { web?.evaluateJavascript(js, null) }
    }
  }

  override fun onNewIntent(intent: Intent) = remember(intent)

  private fun remember(intent: Intent?) {
    when (intent?.action) {
      Intent.ACTION_SEND -> intent.getStringExtra(Intent.EXTRA_TEXT)?.let {
        pending = JSObject().apply { put("share", it); put("subject", intent.getStringExtra(Intent.EXTRA_SUBJECT) ?: "") }
      }
      Intent.ACTION_VIEW -> intent.data?.let {
        pending = JSObject().apply { put("view", it.toString()); put("name", displayName(it)) }
      }
    }
  }

  private fun displayName(uri: Uri): String =
    activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
      if (it.moveToFirst()) it.getString(0) else null
    } ?: uri.lastPathSegment ?: "note.md"

  @Command
  fun takeIntent(invoke: Invoke) {
    invoke.resolve(pending ?: JSObject())
    pending = null
  }

  @Command
  fun readUri(invoke: Invoke) {
    val args = invoke.parseArgs(UriArgs::class.java)
    try {
      val text = activity.contentResolver.openInputStream(Uri.parse(args.uri))!!.bufferedReader().use { it.readText() }
      invoke.resolve(JSObject().apply { put("text", text) })
    } catch (e: Exception) {
      invoke.reject(e.message ?: "could not read the file")
    }
  }

  @Command
  fun writeUri(invoke: Invoke) {
    val args = invoke.parseArgs(UriArgs::class.java)
    try {
      activity.contentResolver.openOutputStream(Uri.parse(args.uri), "wt")!!.bufferedWriter().use { it.write(args.text ?: "") }
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject(e.message ?: "the app that shared this file does not allow saving")
    }
  }

  // Paint the area behind the status and navigation bars in the theme's colour, with readable icons.
  @Command
  fun setBars(invoke: Invoke) {
    val args = invoke.parseArgs(BarArgs::class.java)
    activity.runOnUiThread {
      activity.window.decorView.setBackgroundColor(Color.parseColor(args.color))
      WindowInsetsControllerCompat(activity.window, activity.window.decorView).apply {
        isAppearanceLightStatusBars = !args.dark
        isAppearanceLightNavigationBars = !args.dark
      }
    }
    invoke.resolve(insets)
  }

  // Hands a downloaded APK to Android's package installer, which asks the user to confirm.
  @Command
  fun install(invoke: Invoke) {
    val args = invoke.parseArgs(PathArgs::class.java)
    val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", File(args.path))
    val intent = Intent(Intent.ACTION_VIEW)
      .setDataAndType(uri, "application/vnd.android.package-archive")
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    activity.startActivity(intent)
    invoke.resolve()
  }
}
