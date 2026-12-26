package dev.polaris.tianquan.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

/** Jarvis App 配色（深绿 + 浅画布） */
val JarvisGreen = Color(0xFF123B2F)
val JarvisGreenSoft = Color(0xFF1C5140)
val JarvisCanvas = Color(0xFFF7F5EF)
val JarvisText = Color(0xFF1D2521)
val JarvisUserText = Color(0xFFF6F4EC)
val JarvisMuted = Color(0xFF6F7A73)
val JarvisLine = Color(0xFFDCD8CC)

private val LightColors = lightColorScheme(
    primary = JarvisGreen,
    onPrimary = Color.White,
    secondary = JarvisGreenSoft,
    onSecondary = Color.White,
    background = JarvisCanvas,
    onBackground = JarvisText,
    surface = Color.White,
    onSurface = JarvisText,
    surfaceVariant = Color(0xFFEFECE1),
    onSurfaceVariant = JarvisMuted,
    outline = JarvisLine,
)

private val DarkColors = darkColorScheme(
    primary = Color(0xFF8FC7AE),
    onPrimary = Color(0xFF0A2B20),
    background = Color(0xFF121412),
    surface = Color(0xFF1A1D1B),
    onSurface = Color(0xFFE8E6E1),
)

@Composable
fun PolarisTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = if (isSystemInDarkTheme()) DarkColors else LightColors,
        content = content,
    )
}
