package dev.polaris.tianquan.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val DeepGreen = Color(0xFF0F3D2E)
private val DeepGreenDark = Color(0xFF0A2B20)
private val Paper = Color(0xFFFBFAF7)
private val Line = Color(0xFFE3E0D8)

private val LightColors = lightColorScheme(
    primary = DeepGreen,
    onPrimary = Color.White,
    secondary = Color(0xFF3D6B58),
    onSecondary = Color.White,
    background = Paper,
    onBackground = Color(0xFF1B1B1B),
    surface = Color.White,
    onSurface = Color(0xFF1B1B1B),
    surfaceVariant = Color(0xFFF1EFE9),
    onSurfaceVariant = Color(0xFF55534D),
    outline = Line,
)

private val DarkColors = darkColorScheme(
    primary = Color(0xFF8FC7AE),
    onPrimary = DeepGreenDark,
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
