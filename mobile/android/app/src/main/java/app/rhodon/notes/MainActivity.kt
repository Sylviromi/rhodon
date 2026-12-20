package app.rhodon.notes

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.webkit.ValueCallback
import androidx.activity.compose.setContent
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity

class MainActivity : FragmentActivity() {
    private val model get() = (application as Rhodon).model

    private var imageCallback: ValueCallback<Array<Uri>>? = null
    private val picker = registerForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        imageCallback?.onReceiveValue(uri?.let { arrayOf(it) } ?: emptyArray())
        imageCallback = null
    }

    private val notifyPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    /** Asked once, the first time the calendar has a reminder to deliver. */
    fun askNotifications() {
        val prefs = getSharedPreferences("reminders", MODE_PRIVATE)
        if (Build.VERSION.SDK_INT < 33 || prefs.getBoolean("asked", false)) return
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        prefs.edit().putBoolean("asked", true).apply()
        notifyPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    /** The editor's image button: Android's photo picker, answered back to the page's file input. */
    fun pickImage(callback: ValueCallback<Array<Uri>>) {
        imageCallback?.onReceiveValue(null)
        imageCallback = callback
        picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        model.editor = Editor(this, model)
        if (model.screen == Screen.Loading) model.start()
        opened(intent)
        setContent { App(model, this) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        opened(intent)
    }

    /** Text shared from another app, or a markdown file opened from a file manager. */
    private fun opened(intent: Intent?) {
        when (intent?.action) {
            Intent.ACTION_SEND -> intent.getStringExtra(Intent.EXTRA_TEXT)?.let { model.pendingShare = it to (intent.getStringExtra(Intent.EXTRA_SUBJECT) ?: "") }
            Intent.ACTION_VIEW -> intent.data?.let { model.openLoose(it, displayName(it)) }
        }
        // a tapped reminder opens the calendar on its day
        intent?.getStringExtra(Reminders.EXTRA_DATE)?.let { model.openCalendar(it); intent.removeExtra(Reminders.EXTRA_DATE) }
        intent?.action = null
    }

    private fun displayName(uri: Uri): String =
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
        } ?: uri.lastPathSegment ?: "note.md"

    override fun onStop() {
        model.hidden()
        super.onStop()
    }

    override fun onStart() {
        super.onStart()
        model.shown()
    }

    fun canBiometric(): Boolean =
        BiometricManager.from(this).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.BIOMETRIC_WEAK) == BiometricManager.BIOMETRIC_SUCCESS

    fun biometric(onOk: () -> Unit) {
        val prompt = BiometricPrompt(this, ContextCompat.getMainExecutor(this), object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) = onOk()
        })
        prompt.authenticate(
            BiometricPrompt.PromptInfo.Builder().setTitle("Unlock Rhodon").setNegativeButtonText("Use PIN")
                .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.BIOMETRIC_WEAK).build(),
        )
    }
}
