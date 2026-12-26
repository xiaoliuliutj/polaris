package dev.polaris.tianquan.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

/** Jarvis App 配色（深绿 + 浅画布，和 /app/ 前端同一套 token） */
val JarvisGreen = Color(0xFF123B2F)
val JarvisGreenSoft = Color(0xFF1C5140)
val JarvisCanvas = Color(0xFFF7F5EF)
val JarvisCard = Color(0xFFFFFFFF)
val JarvisText = Color(0xFF1D2521)
val JarvisUserText = Color(0xFFF6F4EC)
val JarvisCream = Color(0xFFF2EFE4)
val JarvisMuted = Color(0xFF6F7A73)
val JarvisLine = Color(0xFFDCD8CC)
val JarvisDanger = Color(0xFFA33A2B)
val JarvisAmber = Color(0xFFB7791F)
val JarvisNavInactive = Color(0xFF8A938D)

private val LightColors = lightColorScheme(
    primary = JarvisGreen,
    onPrimary = Color.White,
    secondary = JarvisGreenSoft,
    onSecondary = Color.White,
    background = JarvisCanvas,
    onBackground = JarvisText,
    surface = JarvisCard,
    onSurface = JarvisText,
    surfaceVariant = Color(0xFFEFECE1),
    onSurfaceVariant = JarvisMuted,
    outline = JarvisLine,
)

/** Jarvis 前端固定亮色主题，不跟随系统深色 */
@Composable
fun PolarisTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = LightColors,
        content = content,
    )
}
