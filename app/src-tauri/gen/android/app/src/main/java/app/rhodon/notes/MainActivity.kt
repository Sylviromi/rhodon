package app.rhodon.notes

import android.os.Bundle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // the page is drawn behind the status and navigation bars and pads itself with --sat/--sab/--sal/--sar
    // (the WebView reports no safe-area insets); the keyboard still shrinks the page so the editor stays visible
    ViewCompat.setOnApplyWindowInsetsListener(findViewById(android.R.id.content)) { v, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      v.setPadding(0, 0, 0, ime)
      RhodonPlugin.setInsets(bars.top, if (ime > 0) 0 else bars.bottom, bars.left, bars.right, resources.displayMetrics.density)
      WindowInsetsCompat.CONSUMED
    }
  }
}
