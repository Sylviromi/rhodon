package app.rhodon.notes

import android.content.Context
import android.os.Build
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import org.json.JSONObject
import kotlin.math.cbrt
import kotlin.math.pow

/** A theme entry as in themes.json: bg, fg, selection, cursor, red, green, yellow, blue, magenta, cyan, bright blue. */
typealias ThemeColors = List<Color>

fun hex(s: String): Color = Color(0xFF000000 or s.removePrefix("#").toLong(16))
fun Color.hex(): String = "#%06x".format(toArgb() and 0xFFFFFF)

fun mix(a: Color, b: Color, t: Float) = Color(a.red + (b.red - a.red) * t, a.green + (b.green - a.green) * t, a.blue + (b.blue - a.blue) * t)

fun lum(c: Color): Double {
    fun ch(v: Float) = if (v <= 0.03928f) v / 12.92 else ((v + 0.055) / 1.055).pow(2.4)
    return 0.2126 * ch(c.red) + 0.7152 * ch(c.green) + 0.0722 * ch(c.blue)
}

fun contrast(a: Color, b: Color): Double {
    val (x, y) = listOf(lum(a), lum(b)).sortedDescending()
    return (x + 0.05) / (y + 0.05)
}

/** Perceived lightness class of a background: dark, mid or light (theme.js tierOf). */
fun tierOf(bg: Color): String {
    val l = 116 * cbrt(lum(bg)) - 16
    return if (l < 25) "dark" else if (l < 75) "mid" else "light"
}

/**
 * The app's colours, worked out from a theme entry the same way theme.js does for the
 * web editor, plus the darker "crust" the panels float on.
 */
data class Palette(
    val bg: Color,
    val fg: Color,
    val panel: Color,
    val crust: Color,
    val line: Color,
    val muted: Color,
    val accent: Color,
    val onAccent: Color,
    val accentBg: Color,
    val red: Color,
    val green: Color,
    val yellow: Color,
    val tagFg: Color,
    val tagBg: Color,
    val dark: Boolean,
)

fun palette(t: ThemeColors): Palette {
    val (bg, fg) = t
    val dark = lum(bg) < 0.4
    val accent = listOf(t[7], t[10], fg).firstOrNull { contrast(it, bg) >= 3 } ?: fg
    fun readable(c: Color) = if (contrast(c, bg) >= 3) c else mix(c, fg, 0.5f)
    val panel = mix(bg, fg, 0.05f)
    var muted = mix(bg, fg, 0.55f)
    var k = 0.6f
    while (contrast(muted, panel) < 4.5 && k < 1.05f) {
        muted = mix(bg, fg, minOf(1f, k)); k += 0.05f
    }
    return Palette(
        bg = bg, fg = fg, panel = panel,
        crust = if (dark) mix(bg, Color.Black, 0.3f) else mix(bg, fg, 0.09f),
        line = mix(bg, fg, 0.14f), muted = muted, accent = accent,
        onAccent = if (lum(accent) > 0.4) Color(0xFF101218) else Color.White,
        accentBg = mix(bg, accent, 0.18f),
        red = readable(t[4]), green = readable(t[5]), yellow = readable(t[6]),
        tagFg = readable(t[5]), tagBg = mix(bg, t[5], 0.16f), dark = dark,
    )
}

/** Every theme the web editor knows, from the themes.json bundled with it. */
object Themes {
    private var all: Map<String, ThemeColors>? = null

    fun load(context: Context): Map<String, ThemeColors> = all ?: run {
        val json = JSONObject(context.assets.open("ui/themes.json").bufferedReader().use { it.readText() })
        json.keys().asSequence().associateWith { name ->
            val a = json.getJSONArray(name)
            (0 until a.length()).map { hex(a.getString(it)) }
        }.also { all = it }
    }

    /**
     * "System": Material You's colours where Android has them (12 and later), else
     * Catppuccin following the system's dark mode, as on the desktop.
     */
    fun system(context: Context, dark: Boolean): ThemeColors {
        if (Build.VERSION.SDK_INT >= 31) {
            val s = if (dark) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
            val green = if (dark) Color(0xFF8FD3A3) else Color(0xFF2E7D4F)
            val yellow = if (dark) Color(0xFFE0B86D) else Color(0xFF8A6100)
            return listOf(s.surface, s.onSurface, s.primaryContainer, s.primary, s.error, green, yellow, s.primary, s.tertiary, s.secondary, s.primary)
        }
        return load(context)[if (dark) "Catppuccin Mocha" else "Catppuccin Latte"]!!
    }
}

val LocalPalette = staticCompositionLocalOf { palette(listOf("#1e1e2e", "#cdd6f4", "#585b70", "#f5e0dc", "#f38ba8", "#a6e3a1", "#f9e2af", "#89b4fa", "#f5c2e7", "#94e2d5", "#89b4fa").map(::hex)) }

/** Material components take their colours from the palette too. */
@Composable
fun RhodonTheme(p: Palette, content: @Composable () -> Unit) {
    val scheme = (if (p.dark) darkColorScheme() else lightColorScheme()).copy(
        primary = p.accent,
        onPrimary = p.onAccent,
        primaryContainer = p.accentBg,
        onPrimaryContainer = p.fg,
        secondary = p.accent,
        background = p.crust,
        onBackground = p.fg,
        surface = p.panel,
        onSurface = p.fg,
        surfaceVariant = p.bg,
        onSurfaceVariant = p.muted,
        surfaceContainer = p.panel,
        surfaceContainerLow = p.panel,
        surfaceContainerHigh = p.panel,
        surfaceContainerHighest = p.line,
        outline = p.line,
        outlineVariant = p.line,
        error = p.red,
    )
    MaterialTheme(colorScheme = scheme) {
        CompositionLocalProvider(LocalPalette provides p, LocalContentColor provides p.fg, content = content)
    }
}
