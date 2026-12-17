package app.rhodon.notes

import android.graphics.Color as AndroidColor
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

@Composable
fun App(model: AppModel, activity: MainActivity) {
    val systemDark = isSystemInDarkTheme()
    LaunchedEffect(systemDark) { model.systemDarkChanged(systemDark) }
    val p = model.palette
    LaunchedEffect(p.dark) {
        val bars = if (p.dark) SystemBarStyle.dark(AndroidColor.TRANSPARENT) else SystemBarStyle.light(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT)
        activity.enableEdgeToEdge(bars, bars)
    }
    RhodonTheme(p) {
        Box(Modifier.fillMaxSize().background(p.crust)) {
            when (model.screen) {
                Screen.Loading -> {}
                Screen.Welcome -> Box(Modifier.systemBarsPadding().imePadding()) { VaultForm(model, first = true) }
                Screen.Main -> MainScreen(model, activity)
            }
            val page = model.pages.lastOrNull()
            AnimatedVisibility(page != null, enter = slideInHorizontally { it / 3 } + fadeIn(), exit = slideOutHorizontally { it / 3 } + fadeOut()) {
                BackHandler { model.pages.removeLastOrNull() }
                Box(Modifier.fillMaxSize().background(p.crust).systemBarsPadding().imePadding()) {
                    page?.let { PageHost(model, activity, it) }
                }
            }
            ToastHost(model, Modifier.align(Alignment.BottomCenter))
            if (model.locked) LockScreen(model, activity)
        }
    }
}

@Composable
fun PageHost(model: AppModel, activity: MainActivity, page: Page) {
    when (page) {
        Page.Settings -> SettingsPage(model, activity)
        Page.Themes -> ThemesPage(model)
        Page.Vaults -> VaultsPage(model)
        Page.Trash -> TrashPage(model)
        Page.Search -> SearchPage(model)
        Page.NewVault -> VaultForm(model, first = false)
        Page.History -> HistoryPage(model)
    }
}

/** A short message at the bottom, with an optional action such as Undo. */
@Composable
fun ToastHost(model: AppModel, modifier: Modifier) {
    val t = model.toast ?: return
    val p = LocalPalette.current
    LaunchedEffect(t) {
        delay(if (t.action != null) 8000 else 4000)
        if (model.toast === t) model.toast = null
    }
    Row(
        modifier.navigationBarsPadding().imePadding().padding(16.dp).fillMaxWidth().clip(RoundedCornerShape(Radius))
            .background(p.line).clickable { model.toast = null }.padding(start = 16.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(t.text, Modifier.weight(1f).padding(vertical = 10.dp), color = if (t.error) p.red else p.fg)
        t.action?.let { (label, fn) ->
            TextButton({ model.toast = null; fn() }) { Text(label, color = p.accent, fontWeight = FontWeight.SemiBold) }
        }
    }
}
