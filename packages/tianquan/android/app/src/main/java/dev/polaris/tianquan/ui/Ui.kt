package dev.polaris.tianquan.ui

import android.content.Context
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import org.json.JSONArray
import org.json.JSONObject
import java.text.DecimalFormat
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

fun showToast(context: Context, text: String) {
    Toast.makeText(context, text, Toast.LENGTH_SHORT).show()
}

fun JSONArray.objects(): List<JSONObject> = (0 until length()).mapNotNull { optJSONObject(it) }

/** 状态栏图标颜色：聊天页深绿顶栏用白图标，其他页面浅画布用深图标 */
@Composable
fun SystemStatusBarStyle(darkIcons: Boolean) {
    val view = LocalView.current
    val context = LocalContext.current
    SideEffect {
        val activity = (context as? android.app.Activity) ?: (view.context as? android.app.Activity) ?: return@SideEffect
        val controller = androidx.core.view.WindowCompat.getInsetsController(activity.window, view)
        controller.isAppearanceLightStatusBars = darkIcons
        controller.isAppearanceLightNavigationBars = true
    }
}

/** org.json 的 JSONObject.NULL 经 optString 会变成 "null"，这里统一当空串处理 */
fun JSONObject.str(key: String): String {
    val v = optString(key, "")
    return if (v == "null") "" else v
}

/* ---------------- 格式化工具（对应 /app/ 前端同名函数） ---------------- */

fun formatTokenExact(n: Int): String = DecimalFormat("#,###").format(n.toLong())

fun formatTokens(n: Int): String {
    val v = n.toDouble()
    return when {
        v >= 1e9 -> String.format("%.2fB", v / 1e9)
        v >= 1e6 -> String.format("%.2fM", v / 1e6)
        v >= 1e3 -> String.format("%.1fk", v / 1e3)
        else -> n.toString()
    }
}

fun formatCost(value: Double?, currency: String?): String {
    val n = value ?: return "—"
    if (n.isNaN() || n.isInfinite()) return "—"
    val symbol = if (currency == "CNY") "¥" else "$"
    return when {
        n == 0.0 -> "${symbol}0"
        n < 0.0001 -> "${symbol}<0.0001"
        n < 0.01 -> symbol + String.format("%.4f", n)
        else -> symbol + String.format("%.3f", n)
    }
}

fun parseIsoLocal(iso: String?): java.time.LocalDateTime? {
    if (iso.isNullOrBlank()) return null
    return runCatching {
        OffsetDateTime.parse(iso).atZoneSameInstant(ZoneId.systemDefault()).toLocalDateTime()
    }.getOrNull()
}

fun formatTime(ts: String?): String {
    val dt = parseIsoLocal(ts) ?: return ""
    return dt.format(DateTimeFormatter.ofPattern("MM-dd HH:mm"))
}

fun formatTaskTime(ts: String?): String {
    val dt = parseIsoLocal(ts) ?: return ts.orEmpty()
    return dt.format(DateTimeFormatter.ofPattern("MM-dd HH:mm"))
}

fun isoMillis(iso: String?): Long {
    if (iso.isNullOrBlank()) return 0L
    return runCatching { Instant.parse(iso).toEpochMilli() }
        .recoverCatching { OffsetDateTime.parse(iso).toInstant().toEpochMilli() }
        .recoverCatching {
            java.time.LocalDateTime.parse(iso).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        }
        .getOrDefault(0L)
}

fun localDateKey(d: LocalDate): String = d.format(DateTimeFormatter.ofPattern("yyyy-MM-dd"))

fun maskId(value: String?): String {
    val s = value.orEmpty().trim()
    if (s.isEmpty()) return "—"
    if (s.length <= 10) return "${s.take(3)}…${s.takeLast(2)}"
    return "${s.take(6)}…${s.takeLast(4)}"
}

/* ---------------- 基础组件 ---------------- */

@Composable
fun JarvisCard(
    modifier: Modifier = Modifier,
    padding: PaddingValues = PaddingValues(12.dp),
    radius: Dp = 12.dp,
    content: @Composable ColumnScope.() -> Unit,
) {
    val shape = RoundedCornerShape(radius)
    Column(
        modifier
            .fillMaxWidth()
            .clip(shape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, shape)
            .padding(padding),
        content = content,
    )
}

@Composable
fun PrimaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val shape = RoundedCornerShape(9.dp)
    Box(
        modifier
            .clip(shape)
            .background(if (enabled) JarvisGreen else JarvisGreen.copy(alpha = 0.4f))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 9.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, color = JarvisUserText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
    }
}

@Composable
fun GhostButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    danger: Boolean = false,
    compact: Boolean = false,
) {
    val shape = RoundedCornerShape(9.dp)
    Box(
        modifier
            .clip(shape)
            .background(if (danger) Color(0xFFFBF3F1) else JarvisCard)
            .border(1.dp, if (danger) Color(0xFFE0C3BC) else JarvisLine, shape)
            .clickable(onClick = onClick)
            .padding(
                horizontal = if (compact) 10.dp else 12.dp,
                vertical = if (compact) 5.dp else 8.dp,
            ),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text,
            color = if (danger) JarvisDanger else JarvisText,
            fontSize = if (compact) 12.sp else 12.5.sp,
        )
    }
}

@Composable
fun AddPillButton(text: String, onClick: () -> Unit) {
    val shape = RoundedCornerShape(999.dp)
    Box(
        Modifier
            .clip(shape)
            .background(Color(0xFFECF4EF))
            .border(1.dp, Color(0xFFC5DCD1), shape)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 5.dp),
    ) {
        Text(text, color = JarvisGreen, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
    }
}

@Composable
fun IconSquareButton(icon: ImageVector, description: String, onClick: () -> Unit) {
    val shape = RoundedCornerShape(10.dp)
    Box(
        Modifier
            .size(34.dp)
            .clip(shape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, shape)
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, contentDescription = description, tint = JarvisMuted, modifier = Modifier.size(17.dp))
    }
}

@Composable
fun BackSquare(onBack: () -> Unit) {
    val shape = RoundedCornerShape(10.dp)
    Box(
        Modifier
            .size(32.dp)
            .clip(shape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, shape)
            .clickable(onClick = onBack),
        contentAlignment = Alignment.Center,
    ) {
        Text("‹", color = JarvisGreen, fontSize = 22.sp, fontWeight = FontWeight.Medium, modifier = Modifier.padding(bottom = 2.dp))
    }
}

@Composable
fun PageHead(
    title: String,
    subtitle: String? = null,
    onBack: (() -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        if (onBack != null) {
            BackSquare(onBack)
            Spacer(Modifier.width(8.dp))
        }
        Column(Modifier.weight(1f)) {
            Text(title, fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = JarvisText, letterSpacing = 0.2.sp)
            if (!subtitle.isNullOrBlank()) {
                Spacer(Modifier.height(3.dp))
                Text(subtitle, fontSize = 11.5.sp, color = JarvisMuted, lineHeight = 15.sp)
            }
        }
        Row(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
            content = actions,
        )
    }
}

@Composable
fun Segmented(options: List<String>, selected: Int, onSelect: (Int) -> Unit, modifier: Modifier = Modifier) {
    Row(
        modifier
            .clip(RoundedCornerShape(9.dp))
            .background(Color(0xFFEBE7DC))
            .padding(3.dp),
        horizontalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        options.forEachIndexed { index, label ->
            val active = index == selected
            Box(
                Modifier
                    .clip(RoundedCornerShape(7.dp))
                    .background(if (active) JarvisCard else Color.Transparent)
                    .clickable { onSelect(index) }
                    .padding(horizontal = 14.dp, vertical = 6.dp),
            ) {
                Text(
                    label,
                    color = if (active) JarvisGreen else JarvisMuted,
                    fontSize = 13.sp,
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                )
            }
        }
    }
}

@Composable
fun StatCard(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
    valueColor: Color = JarvisText,
) {
    val shape = RoundedCornerShape(12.dp)
    Column(
        modifier
            .clip(shape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, shape)
            .padding(12.dp),
    ) {
        Text(label, fontSize = 11.sp, color = JarvisMuted)
        Spacer(Modifier.height(3.dp))
        Text(value, fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = valueColor)
    }
}

@Composable
fun SectionTitle(text: String, modifier: Modifier = Modifier) {
    Text(
        text,
        modifier = modifier.padding(top = 16.dp, bottom = 7.dp, start = 2.dp, end = 2.dp),
        fontSize = 12.sp,
        color = JarvisMuted,
        fontWeight = FontWeight.SemiBold,
    )
}

@Composable
fun HintText(text: String, modifier: Modifier = Modifier, error: Boolean = false) {
    Text(
        text,
        modifier = modifier.padding(horizontal = 2.dp, vertical = 5.dp),
        fontSize = 12.sp,
        lineHeight = 18.sp,
        color = if (error) JarvisDanger else JarvisMuted,
    )
}

@Composable
fun EmptyNote(text: String, modifier: Modifier = Modifier) {
    Text(
        text,
        modifier = modifier.fillMaxWidth().padding(vertical = 26.dp, horizontal = 12.dp),
        fontSize = 13.sp,
        color = JarvisMuted,
        textAlign = TextAlign.Center,
    )
}

@Composable
fun TaskEmpty(text: String) {
    val shape = RoundedCornerShape(12.dp)
    Box(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(Color(0x8CFFFFFF))
            .border(1.dp, JarvisLine, shape)
            .padding(horizontal = 12.dp, vertical = 18.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, fontSize = 12.5.sp, color = JarvisMuted, textAlign = TextAlign.Center)
    }
}

@Composable
fun StatusPill(text: String, bg: Color, fg: Color) {
    Box(
        Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(bg)
            .padding(horizontal = 8.dp, vertical = 2.dp),
    ) {
        Text(text, fontSize = 10.5.sp, lineHeight = 14.sp, color = fg, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
fun SettingRow(label: String, value: String, valueComposable: (@Composable () -> Unit)? = null) {
    Row(
        Modifier.fillMaxWidth().padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, fontSize = 12.5.sp, color = JarvisMuted, modifier = Modifier.width(92.dp))
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterEnd) {
            if (valueComposable != null) valueComposable()
            else Text(value, fontSize = 12.5.sp, color = JarvisText, textAlign = TextAlign.End)
        }
    }
}

@Composable
fun SettingsCard(content: @Composable ColumnScope.() -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, shape)
            .padding(horizontal = 13.dp, vertical = 2.dp),
        content = content,
    )
}

@Composable
fun SectionHead(title: String, trailing: (@Composable () -> Unit)? = null) {
    Row(
        Modifier.fillMaxWidth().padding(bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(title, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = JarvisText, modifier = Modifier.weight(1f))
        trailing?.invoke()
    }
}

@Composable
fun JarvisCheckRow(text: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .clickable { onChange(!checked) }
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(
            checked = checked,
            onCheckedChange = onChange,
            colors = CheckboxDefaults.colors(
                checkedColor = JarvisGreen,
                uncheckedColor = JarvisMuted,
                checkmarkColor = Color.White,
            ),
            modifier = Modifier.size(24.dp),
        )
        Spacer(Modifier.width(6.dp))
        Text(text, fontSize = 12.5.sp, color = JarvisText, lineHeight = 18.sp)
    }
}

@Composable
fun JarvisToggle(checked: Boolean, onChange: (Boolean) -> Unit) {
    val shape = RoundedCornerShape(999.dp)
    Box(
        Modifier
            .width(38.dp)
            .height(22.dp)
            .clip(shape)
            .background(if (checked) JarvisGreenSoft else Color(0xFFD9D5C9))
            .clickable { onChange(!checked) }
            .padding(3.dp),
        contentAlignment = if (checked) Alignment.CenterEnd else Alignment.CenterStart,
    ) {
        Box(Modifier.size(16.dp).clip(CircleShape).background(Color.White))
    }
}

@Composable
fun DialogField(
    label: String,
    value: String,
    onChange: (String) -> Unit,
    placeholder: String = "",
    singleLine: Boolean = true,
    minLines: Int = 1,
    enabled: Boolean = true,
    modifier: Modifier = Modifier,
) {
    Column(modifier.fillMaxWidth().padding(bottom = 10.dp)) {
        Text(label, fontSize = 12.sp, color = JarvisMuted, lineHeight = 16.sp)
        Spacer(Modifier.height(5.dp))
        OutlinedTextField(
            value = value,
            onValueChange = onChange,
            enabled = enabled,
            placeholder = { Text(placeholder, color = Color(0xFFA8B0AA), fontSize = 14.sp) },
            singleLine = singleLine,
            minLines = if (singleLine) 1 else minLines,
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(9.dp),
            textStyle = TextStyle(fontSize = 14.sp, color = JarvisText, lineHeight = 20.sp),
            colors = OutlinedTextFieldDefaults.colors(
                focusedContainerColor = JarvisCanvas,
                unfocusedContainerColor = JarvisCanvas,
                disabledContainerColor = JarvisCanvas,
                focusedBorderColor = JarvisGreenSoft,
                unfocusedBorderColor = JarvisLine,
                disabledBorderColor = JarvisLine,
            ),
        )
    }
}

@Composable
fun JarvisDialog(
    title: String,
    onDismiss: () -> Unit,
    dismissible: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    Dialog(
        onDismissRequest = { if (dismissible) onDismiss() },
        // decorFitsSystemWindows=false：对话框窗口 edge-to-edge，Compose 才能拿到系统栏/输入法 insets 来避让
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Box(
            Modifier
                .fillMaxSize()
                .background(Color(0x73123B2F))
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                ) { if (dismissible) onDismiss() },
            contentAlignment = Alignment.Center,
        ) {
            val shape = RoundedCornerShape(16.dp)
            Column(
                Modifier
                    .windowInsetsPadding(WindowInsets.safeDrawing)
                    .fillMaxWidth()
                    .padding(18.dp)
                    .widthIn(max = 430.dp)
                    .heightIn(max = 640.dp)
                    .clip(shape)
                    .background(JarvisCard)
                    .border(1.dp, JarvisLine, shape)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                    ) { }
                    .verticalScroll(rememberScrollState())
                    .padding(18.dp),
            ) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        title,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = JarvisText,
                        modifier = Modifier.weight(1f),
                    )
                    if (dismissible) {
                        Text(
                            "×",
                            fontSize = 24.sp,
                            color = JarvisMuted,
                            modifier = Modifier.clickable(onClick = onDismiss).padding(start = 8.dp),
                        )
                    }
                }
                Spacer(Modifier.height(12.dp))
                content()
            }
        }
    }
}

@Composable
fun SmallBadge(text: String, bg: Color, fg: Color) {
    Box(Modifier.clip(RoundedCornerShape(999.dp)).background(bg).padding(horizontal = 7.dp, vertical = 2.dp)) {
        Text(text, fontSize = 10.5.sp, color = fg)
    }
}

@Composable
fun MonoText(text: String, modifier: Modifier = Modifier, color: Color = JarvisText, size: TextUnit = 12.sp) {
    Text(text, modifier = modifier, color = color, fontSize = size, lineHeight = 18.sp, fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace)
}
