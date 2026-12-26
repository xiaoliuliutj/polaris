package dev.polaris.tianquan.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.sp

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

/**
 * 默认 LocalTextStyle 来自 typography.bodyLarge；清掉 Material 的 24sp 固定行高和字距，
 * 行高按字号自然撑开（对应前端 CSS 的 line-height: normal），卡片/按钮/分段控件不会被撑高。
 */
private val JarvisTypography = Typography().let { base ->
    base.copy(
        bodyLarge = TextStyle(fontSize = 16.sp, lineHeight = TextUnit.Unspecified, letterSpacing = 0.sp),
        bodyMedium = TextStyle(fontSize = 14.sp, lineHeight = TextUnit.Unspecified, letterSpacing = 0.sp),
        bodySmall = TextStyle(fontSize = 12.sp, lineHeight = TextUnit.Unspecified, letterSpacing = 0.sp),
        labelSmall = TextStyle(fontSize = 11.sp, lineHeight = TextUnit.Unspecified, letterSpacing = 0.sp),
    )
}

/**
 * Jarvis 前端固定亮色主题，不跟随系统深色。
 * 字体按 CSS px 1:1 还原：锁定 fontScale = 1，避免系统「字体大小」把界面撑大。
 */
@Composable
fun PolarisTheme(content: @Composable () -> Unit) {
    val density = LocalDensity.current
    CompositionLocalProvider(LocalDensity provides Density(density.density, fontScale = 1f)) {
        MaterialTheme(
            colorScheme = LightColors,
            typography = JarvisTypography,
            content = content,
        )
    }
}
