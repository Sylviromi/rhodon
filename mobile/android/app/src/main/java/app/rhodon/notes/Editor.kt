package app.rhodon.notes

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.util.Log
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.WebViewAssetLoader
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/**
 * The note editor: the desktop app's web UI (CodeMirror, Yjs) in a WebView, with
 * everything around the note hidden (body.embedded). It reaches the Rust core
 * through [Host], which stands in for Tauri (see app/ui/src/host.js).
 */
class Editor(private val activity: MainActivity, private val model: AppModel) {
    val web: WebView = create()
    private val scope = MainScope()

    /** Run JS in the page; safe from any thread. */
    fun js(code: String) {
        web.post { web.evaluateJavascript(code, null) }
    }

    fun call(fn: String, vararg args: Any?) {
        js("window.embed && embed.$fn(${args.joinToString(",") { jsValue(it) }})")
    }

    fun reload() = web.post {
        model.ready = false
        web.reload()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun create(): WebView {
        // the same origin the Tauri app used, so the page keeps its saved settings and your cursor name
        val assets = WebViewAssetLoader.AssetsPathHandler(activity)
        val loader = WebViewAssetLoader.Builder()
            .setDomain("tauri.localhost")
            .setHttpAllowed(true)
            .addPathHandler("/") { path -> assets.handle("ui/$path") }
            .build()
        return WebView(activity).apply {
            layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            setBackgroundColor(model.palette.bg.toArgb())
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            addJavascriptInterface(Host(), "RhodonHost")
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                    loader.shouldInterceptRequest(request.url)

                // links leave for the browser; the page itself never navigates
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    if (request.url.host != "tauri.localhost") openUrl(request.url.toString())
                    return request.url.host != "tauri.localhost"
                }
            }
            // the image button's file input: Android's photo picker
            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                    activity.pickImage(callback)
                    return true
                }
            }
            loadUrl("http://tauri.localhost/index.html")
        }
    }

    /** Drop focus and the keyboard, for when something covers the page (the drawer, a settings page):
     *  a focused WebView keeps drawing its caret handle, a popup above everything. */
    fun blur() = web.post {
        call("blur")
        web.clearFocus()
        hideKeyboard()
    }

    private fun hideKeyboard() {
        activity.getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(web.windowToken, 0)
    }

    private fun openUrl(url: String) {
        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (e: Exception) {
            model.toast("No app can open $url")
        }
    }

    /** What the page calls; JS reaches these on a background thread. */
    private inner class Host {
        @JavascriptInterface
        fun invoke(id: Int, cmd: String, args: String) {
            scope.launch {
                val (ok, value) = try {
                    true to withContext(Dispatchers.IO) { answer(cmd, JSONObject(args)) }
                } catch (e: Exception) {
                    false to JSONObject.quote(e.message ?: "failed")
                }
                web.evaluateJavascript("__rhResolve($id,$ok,$value)", null)
            }
        }

        @JavascriptInterface
        fun title(text: String, id: String) {
            web.post { model.noteShown(id, text) }
        }

        @JavascriptInterface
        fun ready() {
            web.post { model.editorReady() }
        }
    }

    /** The answer to one invoke, as a JS expression. */
    private fun answer(cmd: String, a: JSONObject): String = when (cmd) {
        "call" -> model.core.call(a.getString("cmd"), a.optJSONObject("args")?.toString() ?: "{}")
        "app_state" -> model.loose?.let { JSONObject().put("open", JSONObject().put("loose", it.name)).toString() }
            ?: model.core.call("app_state", "{}")
        "read_loose" -> JSONObject.quote(model.readLoose())
        "write_loose" -> { model.writeLoose(a.getString("text")); "null" }
        "open_url" -> { openUrl(a.getString("url")); "null" }
        "debug_log" -> { Log.d("rhodon", a.optString("msg")); "null" }
        "hide_keyboard" -> { activity.runOnUiThread { hideKeyboard() }; "null" }
        "notify_schedule" -> {
            val items = a.getJSONArray("items")
            Reminders.schedule(activity, items)
            if (items.length() > 0) activity.runOnUiThread { activity.askNotifications() }
            "null"
        }
        else -> throw IllegalArgumentException("$cmd is not available on the phone")
    }
}

/** A Kotlin value as a JS literal. */
fun jsValue(v: Any?): String = when (v) {
    null -> "null"
    is String -> JSONObject.quote(v)
    is Boolean, is Number -> v.toString()
    is List<*> -> v.joinToString(",", "[", "]") { jsValue(it) }
    else -> JSONObject.quote(v.toString())
}

@Composable
fun EditorView(editor: Editor, modifier: Modifier) {
    AndroidView(factory = { (editor.web.parent as? ViewGroup)?.removeView(editor.web); editor.web }, modifier = modifier)
}
