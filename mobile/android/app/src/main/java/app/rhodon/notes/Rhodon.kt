package app.rhodon.notes

import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import androidx.core.content.FileProvider
import app.rhodon.core.Core
import app.rhodon.core.Events
import java.io.File

/** Holds the Rust core and the app's model for the process's lifetime, so sync keeps
 *  running while the activity is recreated. */
class Rhodon : Application() {
    lateinit var core: Core
    lateinit var model: AppModel

    override fun onCreate() {
        super.onCreate()
        // the Tauri app kept its files in dataDir and new vaults in dataDir/Rhodon; keep both
        core = Core(dataDir.absolutePath, File(dataDir, "Rhodon").absolutePath, Forward(this))
        model = AppModel(this)
    }
}

/** Session events arrive on a Rust thread; the model takes them on the main thread. */
private class Forward(private val app: Rhodon) : Events {
    private val main = Handler(Looper.getMainLooper())
    override fun event(name: String, payload: String) {
        main.post { app.model.onEvent(name, payload) }
    }
}

/** Hands a downloaded APK to Android's package installer, which asks the user to
 *  confirm and only accepts it if it is signed with the same key. */
fun install(context: Context, file: File) {
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
    val intent = Intent(Intent.ACTION_VIEW)
        .setDataAndType(uri, "application/vnd.android.package-archive")
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    context.startActivity(intent)
}
