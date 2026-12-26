package dev.polaris.tianquan.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AccountBalanceWallet
import androidx.compose.material.icons.outlined.Assignment
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.polaris.tianquan.net.PolarisClient
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.net.URLEncoder
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/* ---------------- 应用 launcher ---------------- */

@Composable
fun AppsScreen(onOpen: (String) -> Unit) {
    Column(
        Modifier
            .fillMaxSize()
            .background(JarvisCanvas)
            .statusBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 12.dp),
    ) {
        PageHead(title = "应用")
        Spacer(Modifier.height(4.dp))
        Text("以后的新应用都会放在这里", fontSize = 11.5.sp, color = JarvisMuted)
        Spacer(Modifier.height(12.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            AppTile("日程", "安排 · 提醒", Icons.Outlined.CalendarMonth, Modifier.weight(1f)) { onOpen("schedule") }
            AppTile("定时任务", "自动执行", Icons.Outlined.Schedule, Modifier.weight(1f)) { onOpen("cron") }
            AppTile("账本", "自动记账 · 预算", Icons.Outlined.AccountBalanceWallet, Modifier.weight(1f)) { onOpen("ledger") }
        }
        Spacer(Modifier.height(12.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            AppTile("任务", "后台执行 · 状态", Icons.Outlined.Assignment, Modifier.weight(1f)) { onOpen("tasks") }
            Spacer(Modifier.weight(1f))
            Spacer(Modifier.weight(1f))
        }
    }
}

@Composable
private fun AppTile(title: String, subtitle: String, icon: ImageVector, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier = modifier
            .clip(shape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, shape)
            .clickable(onClick = onClick)
            .padding(horizontal = 6.dp, vertical = 14.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            Modifier
                .size(48.dp)
                .clip(RoundedCornerShape(14.dp))
                .background(JarvisGreen),
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = null, tint = JarvisCream, modifier = Modifier.size(24.dp))
        }
        Spacer(Modifier.height(6.dp))
        Text(title, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = JarvisText)
        Spacer(Modifier.height(2.dp))
        Text(subtitle, fontSize = 10.5.sp, color = JarvisMuted, textAlign = androidx.compose.ui.text.style.TextAlign.Center, lineHeight = 13.sp)
    }
}

/* ---------------- 公共小按钮 ---------------- */

@Composable
private fun TaskActionButton(
    text: String,
    primary: Boolean = false,
    danger: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(8.dp)
    val bg = when {
        danger -> Color.Transparent
        primary -> Color(0xFFEAF3EE)
        else -> JarvisCard
    }
    val border = when {
        danger -> Color.Transparent
        primary -> Color(0xFFC5DCD1)
        else -> JarvisLine
    }
    val fg = when {
        danger -> JarvisDanger
        primary -> JarvisGreen
        else -> JarvisText
    }
    Box(
        Modifier
            .height(28.dp)
            .alpha(if (enabled) 1f else 0.4f)
            .clip(shape)
            .background(bg)
            .border(1.dp, border, shape)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 11.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, fontSize = 12.sp, color = fg, fontWeight = if (primary) FontWeight.SemiBold else FontWeight.Normal)
    }
}

@Composable
private fun FilterPill(text: String, selected: Boolean, onClick: () -> Unit) {
    val shape = RoundedCornerShape(999.dp)
    Box(
        Modifier
            .clip(shape)
            .background(if (selected) JarvisGreen else JarvisCard)
            .border(1.dp, if (selected) JarvisGreen else JarvisLine, shape)
            .clickable(onClick = onClick)
            .padding(horizontal = 11.dp, vertical = 5.dp),
    ) {
        Text(text, fontSize = 12.sp, color = if (selected) JarvisCream else JarvisText)
    }
}

@Composable
internal fun PillChooser(options: List<Pair<String, String>>, value: String, onSelect: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        options.chunked(4).forEach { rowItems ->
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                rowItems.forEach { (key, label) ->
                    FilterPill(label, key == value) { onSelect(key) }
                }
            }
        }
    }
}

/* ---------------- 日程 ---------------- */

private fun scheduleStatusText(s: JSONObject, now: Long): String = when (s.str("status")) {
    "done" -> if (s.str("confirmSource") == "timeout") "视为完成" else "已完成"
    "cancelled" -> "已取消"
    "unconfirmed" -> "未确定"
    "pending" -> {
        val start = isoMillis(s.optString("startAt"))
        when {
            start < now -> "待完成"
            s.str("reminderSentAt").isNotBlank() -> "已提醒"
            else -> "待提醒"
        }
    }
    else -> s.str("status")
}

private fun scheduleStatusStyle(s: JSONObject, now: Long): Pair<Color, Color> {
    return when (s.str("status")) {
        "done", "cancelled" -> Color(0xFFEFEDE5) to Color(0xFF858B85)
        "unconfirmed" -> Color(0xFFF7EDDA) to Color(0xFF94651E)
        "pending" -> when {
            isoMillis(s.optString("startAt")) < now -> Color(0xFFF7EDDA) to Color(0xFF94651E)
            s.str("reminderSentAt").isNotBlank() -> Color(0xFFE9EEF5) to Color(0xFF45617F)
            else -> Color(0xFFE6EFE9) to Color(0xFF2C6B50)
        }
        else -> Color(0xFFEFEDE5) to Color(0xFF7C837D)
    }
}

private fun formatLocalInput(iso: String?): String {
    val dt = parseIsoLocal(iso) ?: return ""
    return dt.format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm"))
}

private fun parseLocalInput(text: String): LocalDateTime? {
    val t = text.trim().replace('T', ' ')
    if (t.isBlank()) return null
    return runCatching { LocalDateTime.parse(t, DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")) }.getOrNull()
}

@Composable
fun ScheduleScreen(client: PolarisClient, onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var schedules by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var nowMs by remember { mutableStateOf(System.currentTimeMillis()) }
    var error by remember { mutableStateOf("") }
    var showRest by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf<JSONObject?>(null) }
    var showModal by remember { mutableStateOf(false) }
    var deleteTarget by remember { mutableStateOf<JSONObject?>(null) }

    fun load() {
        scope.launch {
            client.getJson("/api/v1/tasks")
                .onSuccess {
                    val serverNow = isoMillis(it.optString("now"))
                    nowMs = if (serverNow > 0) serverNow else System.currentTimeMillis()
                    schedules = it.optJSONArray("schedules")?.objects() ?: emptyList()
                    error = ""
                }
                .onFailure { error = it.message ?: "加载失败" }
        }
    }
    LaunchedEffect(Unit) { load() }

    val upcoming = schedules
        .filter { s ->
            val status = s.str("status")
            (status == "unconfirmed") || (status == "pending" && isoMillis(s.optString("startAt")) >= nowMs - 5 * 60000)
        }
        .sortedBy { isoMillis(it.optString("startAt")) }
    val upcomingIds = upcoming.map { it.optString("id") }.toSet()
    val rest = schedules
        .filter { it.optString("id") !in upcomingIds }
        .sortedByDescending { isoMillis(it.optString("startAt")) }

    Column(
        Modifier
            .fillMaxSize()
            .background(JarvisCanvas)
            .statusBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 12.dp),
    ) {
        PageHead(
            title = "日程",
            subtitle = if (upcoming.isNotEmpty()) "${upcoming.size} 条待办日程" else "暂无待办日程",
            onBack = onBack,
            actions = {
                AddPillButton("＋ 日程") {
                    editing = null
                    showModal = true
                }
                IconSquareButton(Icons.Outlined.Refresh, "刷新") { load() }
            },
        )
        Spacer(Modifier.height(14.dp))
        if (error.isNotBlank()) {
            HintText("加载失败：$error", error = true)
        }
        if (schedules.isEmpty()) {
            TaskEmpty("还没有日程，点右上角「＋ 日程」新建一条")
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                upcoming.forEach { s ->
                    ScheduleCard(
                        s = s,
                        now = nowMs,
                        onEdit = { editing = s; showModal = true },
                        onDone = {
                            scope.launch {
                                val id = URLEncoder.encode(s.optString("id"), "UTF-8")
                                client.putJson("/api/v1/schedules/$id", JSONObject().put("status", "done"))
                                    .onSuccess { showToast(context, "已完成"); load() }
                                    .onFailure { showToast(context, "操作失败：${it.message}") }
                            }
                        },
                        onDelete = { deleteTarget = s },
                    )
                }
                if (rest.isNotEmpty()) {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clickable { showRest = !showRest }
                            .padding(vertical = 6.dp, horizontal = 2.dp),
                    ) {
                        Text("更早的日程（${rest.size}）", fontSize = 12.sp, color = JarvisMuted)
                    }
                    if (showRest) {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            rest.take(30).forEach { s ->
                                ScheduleCard(
                                    s = s,
                                    now = nowMs,
                                    onEdit = { editing = s; showModal = true },
                                    onDone = {
                                        scope.launch {
                                            val id = URLEncoder.encode(s.optString("id"), "UTF-8")
                                            client.putJson("/api/v1/schedules/$id", JSONObject().put("status", "done"))
                                                .onSuccess { showToast(context, "已完成"); load() }
                                                .onFailure { showToast(context, "操作失败：${it.message}") }
                                        }
                                    },
                                    onDelete = { deleteTarget = s },
                                )
                            }
                        }
                    }
                }
            }
        }
        Spacer(Modifier.height(16.dp))
    }

    if (showModal) {
        ScheduleModal(
            client = client,
            editing = editing,
            onDismiss = { showModal = false },
            onSaved = { msg ->
                showModal = false
                showToast(context, msg)
                load()
            },
        )
    }

    deleteTarget?.let { target ->
        val id = target.optString("id")
        val title = target.str("title").ifBlank { "（无标题）" }
        JarvisDialog(title = "删除日程", onDismiss = { deleteTarget = null }) {
            Text("删除这条日程？「$title」", fontSize = 13.sp, color = JarvisText, lineHeight = 20.sp)
            Spacer(Modifier.height(14.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                GhostButton("取消", onClick = { deleteTarget = null })
                Spacer(Modifier.width(8.dp))
                PrimaryButton("删除", onClick = {
                    deleteTarget = null
                    scope.launch {
                        val enc = URLEncoder.encode(id, "UTF-8")
                        client.deleteJson("/api/v1/schedules/$enc")
                            .onSuccess { showToast(context, "已删除"); load() }
                            .onFailure { showToast(context, "删除失败：${it.message}") }
                    }
                })
            }
        }
    }
}

@Composable
private fun ScheduleStatusPill(status: String, colors: Pair<Color, Color>) {
    StatusPill(status, colors.first, colors.second)
}

@Composable
private fun ScheduleCard(
    s: JSONObject,
    now: Long,
    onEdit: () -> Unit,
    onDone: () -> Unit,
    onDelete: () -> Unit,
) {
    val status = s.str("status").ifBlank { "pending" }
    val start = isoMillis(s.optString("startAt"))
    val overdue = status == "pending" && start < now
    val settled = status == "done" || status == "cancelled" || status == "unconfirmed"
    val shape = RoundedCornerShape(14.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .alpha(if (settled) 0.72f else 1f)
            .clip(shape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, shape)
            .padding(horizontal = 12.dp, vertical = 11.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(11.dp)) {
            val whenShape = RoundedCornerShape(10.dp)
            val whenColors = when {
                overdue -> Triple(Color(0xFFFBF4E6), Color(0xFFF0E0C2), JarvisAmber)
                settled -> Triple(Color(0xFFF4F2EC), JarvisLine, JarvisMuted)
                else -> Triple(Color(0xFFF3F7F4), Color(0xFFE2ECE6), JarvisGreen)
            }
            Column(
                Modifier
                    .width(66.dp)
                    .clip(whenShape)
                    .background(whenColors.first)
                    .border(1.dp, whenColors.second, whenShape)
                    .padding(vertical = 6.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                val dt = parseIsoLocal(s.optString("startAt"))
                val nowYear = LocalDate.now().year
                val dateText = when {
                    dt == null -> "--"
                    dt.year == nowYear -> "%02d-%02d".format(dt.monthValue, dt.dayOfMonth)
                    else -> "%d-%02d-%02d".format(dt.year, dt.monthValue, dt.dayOfMonth)
                }
                val timeText = if (dt != null) "%02d:%02d".format(dt.hour, dt.minute) else "--:--"
                Text(dateText, fontSize = 10.sp, color = JarvisMuted, lineHeight = 13.sp)
                Text(timeText, fontSize = 15.sp, fontWeight = FontWeight.Bold, color = whenColors.third, lineHeight = 19.sp)
            }
            Column(Modifier.weight(1f)) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
                    Text(
                        s.str("title").ifBlank { "（无标题）" },
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = JarvisText,
                        lineHeight = 20.sp,
                        modifier = Modifier.weight(1f),
                    )
                    Spacer(Modifier.width(10.dp))
                    val (bg, fg) = scheduleStatusStyle(s, now)
                    StatusPill(scheduleStatusText(s, now), bg, fg)
                }
                Spacer(Modifier.height(4.dp))
                val remind = s.optInt("remindBeforeMinutes")
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (s.str("priority") == "high") {
                        Text("重要", fontSize = 11.5.sp, color = JarvisAmber, fontWeight = FontWeight.SemiBold)
                        Text(" · ", fontSize = 11.5.sp, color = JarvisMuted)
                    }
                    Text(if (remind > 0) "提前 $remind 分钟提醒" else "准时提醒", fontSize = 11.5.sp, color = JarvisMuted)
                }
                val notes = s.str("notes")
                if (notes.isNotBlank()) {
                    Spacer(Modifier.height(7.dp))
                    Text(
                        notes,
                        fontSize = 12.5.sp,
                        lineHeight = 20.sp,
                        color = Color(0xFF3A423E),
                        maxLines = 4,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                val outcome = s.str("outcome")
                if (outcome.isNotBlank()) {
                    Spacer(Modifier.height(6.dp))
                    Text("结果：$outcome", fontSize = 12.sp, lineHeight = 18.sp, color = JarvisMuted)
                }
            }
        }
        Spacer(Modifier.height(10.dp))
        Box(Modifier.fillMaxWidth().height(1.dp).background(Color(0xFFF0EDE4)))
        Spacer(Modifier.height(6.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
            TaskActionButton("编辑", onClick = onEdit)
            Spacer(Modifier.width(6.dp))
            if (status == "pending" || status == "unconfirmed") {
                TaskActionButton("完成", primary = true, onClick = onDone)
                Spacer(Modifier.width(6.dp))
            }
            TaskActionButton("删除", danger = true, onClick = onDelete)
        }
    }
}

@Composable
private fun ScheduleModal(
    client: PolarisClient,
    editing: JSONObject?,
    onDismiss: () -> Unit,
    onSaved: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var title by remember { mutableStateOf(editing?.str("title").orEmpty()) }
    var start by remember { mutableStateOf(formatLocalInput(editing?.str("startAt"))) }
    var expected by remember { mutableStateOf(formatLocalInput(editing?.str("expectedDoneAt"))) }
    var remind by remember { mutableStateOf((editing?.optInt("remindBeforeMinutes") ?: 0).toString()) }
    var notes by remember { mutableStateOf(editing?.str("notes").orEmpty()) }
    var priority by remember { mutableStateOf(editing?.str("priority")?.ifBlank { "normal" } ?: "normal") }
    var error by remember { mutableStateOf("") }
    var saving by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }

    fun save() {
        if (saving) return
        val t = title.trim()
        if (t.isEmpty()) {
            error = "请填写标题"
            return
        }
        val startDt = parseLocalInput(start)
        if (startDt == null) {
            error = "时间格式应为 YYYY-MM-DD HH:mm"
            return
        }
        val body = JSONObject()
            .put("title", t)
            .put("startAt", startDt.format(DateTimeFormatter.ISO_LOCAL_DATE_TIME))
            .put("remindBeforeMinutes", remind.trim().toIntOrNull() ?: 0)
            .put("notes", notes.trim())
            .put("priority", priority)
        if (expected.isNotBlank()) {
            val exp = parseLocalInput(expected)
            if (exp != null) body.put("expectedDoneAt", exp.format(DateTimeFormatter.ISO_LOCAL_DATE_TIME))
        }
        saving = true
        scope.launch {
            val result = if (editing != null) {
                client.putJson("/api/v1/schedules/${URLEncoder.encode(editing.optString("id"), "UTF-8")}", body)
            } else {
                client.postJson("/api/v1/schedules", body)
            }
            saving = false
            result.onSuccess { onSaved("已保存") }
                .onFailure { error = "保存失败：${it.message}" }
        }
    }

    JarvisDialog(title = if (editing != null) "编辑日程" else "新日程", onDismiss = onDismiss) {
        DialogField("标题", title, { title = it }, placeholder = "例如：体检 / 和小王吃饭")
        DialogField("时间", start, { start = it }, placeholder = "2026-12-04 10:00")
        DialogField("预计完成时间（可选，留空默认按开始后 1 小时）", expected, { expected = it }, placeholder = "2026-12-04 11:00")
        DialogField("提前提醒（分钟，0 = 准时）", remind, { remind = it.filter { c -> c.isDigit() } }, placeholder = "0")
        DialogField("备注（可选）", notes, { notes = it }, placeholder = "地址、要带的东西…", singleLine = false, minLines = 3)
        Text("优先级", fontSize = 12.sp, color = JarvisMuted)
        Spacer(Modifier.height(5.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf("normal" to "普通", "high" to "高", "low" to "低").forEach { (key, label) ->
                FilterPill(label, priority == key) { priority = key }
            }
        }
        Spacer(Modifier.height(8.dp))
        if (error.isNotBlank()) {
            Text(error, color = JarvisDanger, fontSize = 12.sp)
            Spacer(Modifier.height(6.dp))
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            if (editing != null) {
                GhostButton("删除", danger = true, compact = true, onClick = { confirmDelete = true })
            }
            Spacer(Modifier.weight(1f))
            PrimaryButton(if (saving) "保存中…" else "保存", enabled = !saving, onClick = { save() })
        }
    }

    if (confirmDelete && editing != null) {
        JarvisDialog(title = "删除日程", onDismiss = { confirmDelete = false }) {
            Text("删除这条日程？", fontSize = 13.sp, color = JarvisText)
            Spacer(Modifier.height(14.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                GhostButton("取消", onClick = { confirmDelete = false })
                Spacer(Modifier.width(8.dp))
                PrimaryButton("删除", onClick = {
                    confirmDelete = false
                    scope.launch {
                        client.deleteJson("/api/v1/schedules/${URLEncoder.encode(editing.optString("id"), "UTF-8")}")
                            .onSuccess { onSaved("已删除") }
                            .onFailure { error = "删除失败：${it.message}" }
                    }
                })
            }
        }
    }
}

/* ---------------- 定时任务 ---------------- */

private fun cronLastText(last: JSONObject?): String {
    if (last == null) return "暂无记录"
    val time = formatTaskTime(last.optString("at"))
    if (last.optBoolean("isError")) return "$time · 失败"
    if (last.optBoolean("silent")) return "$time · 静默（无提醒）"
    val text = last.str("text").replace(Regex("\\s+"), " ").trim()
    val short = if (text.length > 120) text.take(120) + "…" else text
    return "$time · $short"
}

private fun cronRuleOf(s: JSONObject): String = when {
    s.has("dailyRandom") -> if (s.str("dailyRandom") == "wake") "randomWake" else "randomSleep"
    s.has("at") -> "once"
    s.has("idleHours") -> "idle"
    !s.has("hour") -> "hourly"
    s.has("dayOfMonth") -> "monthly"
    s.has("dayOfWeek") -> "weekly"
    else -> "daily"
}

/** 一次性任务的 schedule.at（毫秒时间戳或 ISO 字符串）→ 编辑框里的本地时间 YYYY-MM-DD HH:mm */
private fun atToLocalInput(at: Any?): String = when (at) {
    is Number -> Instant.ofEpochMilli(at.toLong()).atZone(ZoneId.systemDefault())
        .format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm"))
    is String -> parseIsoLocal(at)?.format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm"))
        ?: at.take(16).replace('T', ' ')
    else -> ""
}

@Composable
fun CronScreen(client: PolarisClient, onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var crons by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var error by remember { mutableStateOf("") }
    var editing by remember { mutableStateOf<JSONObject?>(null) }
    var showModal by remember { mutableStateOf(false) }
    var archiveFor by remember { mutableStateOf<JSONObject?>(null) }
    var deleteTarget by remember { mutableStateOf<JSONObject?>(null) }

    fun load() {
        scope.launch {
            client.getJson("/api/v1/tasks")
                .onSuccess {
                    crons = it.optJSONArray("crons")?.objects() ?: emptyList()
                    error = ""
                }
                .onFailure { error = it.message ?: "加载失败" }
        }
    }
    LaunchedEffect(Unit) { load() }
    val activeCount = crons.count { it.optBoolean("enabled", true) }

    Column(
        Modifier
            .fillMaxSize()
            .background(JarvisCanvas)
            .statusBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 12.dp),
    ) {
        PageHead(
            title = "定时任务",
            subtitle = if (activeCount > 0) "$activeCount 个定时任务启用" else "定时任务未启用",
            onBack = onBack,
            actions = {
                AddPillButton("＋ 定时任务") {
                    editing = null
                    showModal = true
                }
                IconSquareButton(Icons.Outlined.Refresh, "刷新") { load() }
            },
        )
        Spacer(Modifier.height(14.dp))
        if (error.isNotBlank()) HintText("加载失败：$error", error = true)
        if (crons.isEmpty()) {
            TaskEmpty("还没有定时任务，点右上角「＋ 定时任务」新建一条")
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                crons.forEach { c ->
                    CronCard(
                        c = c,
                        onEdit = { editing = c; showModal = true },
                        onToggle = {
                            val next = !c.optBoolean("enabled", true)
                            scope.launch {
                                val id = URLEncoder.encode(c.optString("id"), "UTF-8")
                                client.putJson("/api/v1/crons/$id", JSONObject().put("enabled", next))
                                    .onSuccess { showToast(context, if (next) "已启用" else "已停用"); load() }
                                    .onFailure { showToast(context, "操作失败：${it.message}") }
                            }
                        },
                        onArchive = { archiveFor = c },
                        onDelete = { deleteTarget = c },
                    )
                }
            }
        }
        Spacer(Modifier.height(16.dp))
    }

    if (showModal) {
        CronModal(
            client = client,
            editing = editing,
            onDismiss = { showModal = false },
            onSaved = { msg ->
                showModal = false
                showToast(context, msg)
                load()
            },
        )
    }

    archiveFor?.let { c ->
        CronArchiveModal(client, c.optString("id"), { archiveFor = null })
    }

    deleteTarget?.let { target ->
        val id = target.optString("id")
        val title = target.str("summary").ifBlank { id }
        JarvisDialog(title = "删除定时任务", onDismiss = { deleteTarget = null }) {
            Text("删除这个定时任务？「$title」", fontSize = 13.sp, color = JarvisText, lineHeight = 20.sp)
            Spacer(Modifier.height(14.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                GhostButton("取消", onClick = { deleteTarget = null })
                Spacer(Modifier.width(8.dp))
                PrimaryButton("删除", onClick = {
                    deleteTarget = null
                    scope.launch {
                        client.deleteJson("/api/v1/crons/${URLEncoder.encode(id, "UTF-8")}")
                            .onSuccess { showToast(context, "已删除"); load() }
                            .onFailure { showToast(context, "删除失败：${it.message}") }
                    }
                })
            }
        }
    }
}

@Composable
private fun CronCard(
    c: JSONObject,
    onEdit: () -> Unit,
    onToggle: () -> Unit,
    onArchive: () -> Unit,
    onDelete: () -> Unit,
) {
    val enabled = c.optBoolean("enabled", true)
    val shape = RoundedCornerShape(14.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .alpha(if (enabled) 1f else 0.72f)
            .clip(shape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, shape)
            .padding(horizontal = 12.dp, vertical = 11.dp),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
            Row(Modifier.weight(1f), verticalAlignment = Alignment.Top) {
                Box(
                    Modifier
                        .padding(top = 6.dp)
                        .size(7.dp)
                        .clip(RoundedCornerShape(999.dp))
                        .background(if (enabled) Color(0xFF4A9D73) else Color(0xFFB8BDB8)),
                )
                Spacer(Modifier.width(7.dp))
                Text(
                    c.str("summary").ifBlank { c.optString("id") },
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = JarvisText,
                    lineHeight = 20.sp,
                )
            }
            Spacer(Modifier.width(10.dp))
            if (enabled) StatusPill("启用", Color(0xFFE6EFE9), Color(0xFF2C6B50))
            else StatusPill("停用", Color(0xFFEFEDE5), Color(0xFF858B85))
        }
        Spacer(Modifier.height(6.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            val schedShape = RoundedCornerShape(6.dp)
            Box(
                Modifier
                    .clip(schedShape)
                    .background(Color(0xFFEEF4F0))
                    .padding(horizontal = 8.dp, vertical = 2.dp),
            ) {
                Text(
                    c.str("scheduleText").ifBlank { "未设置时间" },
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = JarvisGreen,
                )
            }
            Spacer(Modifier.width(8.dp))
            Text(
                c.optString("id"),
                fontSize = 10.5.sp,
                color = JarvisMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }
        Spacer(Modifier.height(7.dp))
        val lastShape = RoundedCornerShape(8.dp)
        Box(
            Modifier
                .fillMaxWidth()
                .clip(lastShape)
                .background(Color(0xFFFAF9F5))
                .border(1.dp, Color(0xFFEFEDE5), lastShape)
                .padding(horizontal = 9.dp, vertical = 6.dp),
        ) {
            Text("最近：${cronLastText(c.optJSONObject("last"))}", fontSize = 11.5.sp, lineHeight = 17.sp, color = JarvisMuted)
        }
        Spacer(Modifier.height(10.dp))
        Box(Modifier.fillMaxWidth().height(1.dp).background(Color(0xFFF0EDE4)))
        Spacer(Modifier.height(6.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
            TaskActionButton("编辑", onClick = onEdit)
            Spacer(Modifier.width(6.dp))
            TaskActionButton(if (enabled) "停用" else "启用", onClick = onToggle)
            Spacer(Modifier.width(6.dp))
            TaskActionButton("记录", onClick = onArchive)
            Spacer(Modifier.width(6.dp))
            TaskActionButton("删除", danger = true, onClick = onDelete)
        }
    }
}

@Composable
private fun CronModal(
    client: PolarisClient,
    editing: JSONObject?,
    onDismiss: () -> Unit,
    onSaved: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val s = editing?.optJSONObject("schedule") ?: JSONObject()
    var id by remember { mutableStateOf(editing?.optString("id").orEmpty()) }
    var summary by remember { mutableStateOf(editing?.str("summary").orEmpty()) }
    var prompt by remember { mutableStateOf(editing?.str("prompt").orEmpty()) }
    var enabled by remember { mutableStateOf(editing?.optBoolean("enabled", true) ?: true) }
    var rule by remember { mutableStateOf(if (editing != null) cronRuleOf(s) else "daily") }
    var dow by remember { mutableStateOf(if (s.has("dayOfWeek")) s.optInt("dayOfWeek").toString() else "1") }
    var dom by remember { mutableStateOf(if (s.has("dayOfMonth")) s.optInt("dayOfMonth").toString() else "1") }
    var hour by remember { mutableStateOf(if (s.has("hour")) s.optInt("hour").toString() else "9") }
    var minute by remember { mutableStateOf(if (s.has("minute")) s.optInt("minute").toString() else "0") }
    var minuteOnly by remember { mutableStateOf(if (s.has("minute")) s.optInt("minute").toString() else "0") }
    var once by remember { mutableStateOf(if (s.has("at")) atToLocalInput(s.opt("at")) else "") }
    var idleHours by remember { mutableStateOf(if (s.has("idleHours")) s.optDouble("idleHours").toString() else "1.5") }
    var refire by remember { mutableStateOf(if (s.has("refireHours")) s.optDouble("refireHours").toString() else "") }
    var error by remember { mutableStateOf("") }
    var saving by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }

    fun save() {
        if (saving) return
        val schedule = JSONObject()
        try {
            when (rule) {
                "daily" -> schedule.put("hour", hour.trim().toInt()).put("minute", minute.trim().toInt())
                "weekly" -> schedule.put("dayOfWeek", dow.toInt()).put("hour", hour.trim().toInt()).put("minute", minute.trim().toInt())
                "monthly" -> schedule.put("dayOfMonth", dom.trim().toInt()).put("hour", hour.trim().toInt()).put("minute", minute.trim().toInt())
                "hourly" -> schedule.put("minute", minuteOnly.trim().toInt())
                "once" -> {
                    val dt = parseLocalInput(once)
                    if (dt == null) {
                        error = "请填写触发时间（YYYY-MM-DD HH:mm）"
                        return
                    }
                    schedule.put("at", dt.format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")))
                }
                "idle" -> {
                    schedule.put("idleHours", idleHours.trim().toDouble())
                    val r = refire.trim().toDoubleOrNull()
                    if (refire.isNotBlank() && r != null) schedule.put("refireHours", r)
                }
                "randomSleep" -> schedule.put("dailyRandom", "sleep-start")
                "randomWake" -> schedule.put("dailyRandom", "wake")
            }
        } catch (e: Exception) {
            error = "请检查时间规则里的数字"
            return
        }
        if (prompt.trim().isEmpty()) {
            error = "请填写任务指令"
            return
        }
        val body = JSONObject()
            .put("summary", summary.trim())
            .put("prompt", prompt.trim())
            .put("enabled", enabled)
            .put("schedule", schedule)
        val createBody = JSONObject(body.toString())
        if (editing == null && id.trim().isNotEmpty()) createBody.put("id", id.trim())
        saving = true
        scope.launch {
            val result = if (editing != null) {
                client.putJson("/api/v1/crons/${URLEncoder.encode(editing.optString("id"), "UTF-8")}", body)
            } else {
                client.postJson("/api/v1/crons", createBody)
            }
            saving = false
            result.onSuccess { onSaved("已保存") }
                .onFailure { error = "保存失败：${it.message}" }
        }
    }

    JarvisDialog(title = if (editing != null) "编辑定时任务" else "新定时任务", onDismiss = onDismiss) {
        DialogField(
            "任务 ID（字母开头；创建后不可改）",
            id,
            { id = it },
            placeholder = "如 my-reminder",
            enabled = editing == null,
        )
        DialogField("简要描述（列表和消息标签里显示）", summary, { summary = it }, placeholder = "如 每日喝水提醒")
        Text("时间规则", fontSize = 12.sp, color = JarvisMuted)
        Spacer(Modifier.height(5.dp))
        PillChooser(
            options = listOf(
                "daily" to "每天",
                "weekly" to "每周",
                "monthly" to "每月某日",
                "hourly" to "每小时",
                "once" to "一次性",
                "idle" to "空闲触发",
                "randomSleep" to "每天随机（入睡）",
                "randomWake" to "每天随机（起床）",
            ),
            value = rule,
            onSelect = { rule = it; error = "" },
        )
        Spacer(Modifier.height(10.dp))
        if (rule == "weekly") {
            Text("星期", fontSize = 12.sp, color = JarvisMuted)
            Spacer(Modifier.height(5.dp))
            PillChooser(
                options = listOf("1" to "周一", "2" to "周二", "3" to "周三", "4" to "周四", "5" to "周五", "6" to "周六", "0" to "周日"),
                value = dow,
                onSelect = { dow = it },
            )
            Spacer(Modifier.height(10.dp))
        }
        if (rule == "monthly") {
            DialogField("每月几号（1-31，没有该日则月末触发）", dom, { dom = it.filter { c -> c.isDigit() } })
        }
        if (rule == "daily" || rule == "weekly" || rule == "monthly") {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                DialogField("小时（0-23）", hour, { hour = it.filter { c -> c.isDigit() } }, modifier = Modifier.weight(1f))
                DialogField("分钟（0-59）", minute, { minute = it.filter { c -> c.isDigit() } }, modifier = Modifier.weight(1f))
            }
        }
        if (rule == "hourly") {
            DialogField("每小时的第几分钟（0-59）", minuteOnly, { minuteOnly = it.filter { c -> c.isDigit() } })
        }
        if (rule == "once") {
            DialogField("触发时间", once, { once = it }, placeholder = "2026-12-04 10:00")
        }
        if (rule == "idle") {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                DialogField("空闲多少小时后触发", idleHours, { idleHours = it }, modifier = Modifier.weight(1f))
                DialogField("再次触发的间隔（小时，可选）", refire, { refire = it }, modifier = Modifier.weight(1f))
            }
        }
        DialogField(
            "任务指令（prompt，写给模型执行）",
            prompt,
            { prompt = it },
            placeholder = "定时触发时让 Jarvis 做什么…",
            singleLine = false,
            minLines = 5,
        )
        JarvisCheckRow("启用", enabled) { enabled = it }
        Spacer(Modifier.height(6.dp))
        if (error.isNotBlank()) {
            Text(error, color = JarvisDanger, fontSize = 12.sp, lineHeight = 18.sp)
            Spacer(Modifier.height(6.dp))
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            if (editing != null) {
                GhostButton("删除", danger = true, compact = true, onClick = { confirmDelete = true })
            }
            Spacer(Modifier.weight(1f))
            PrimaryButton(if (saving) "保存中…" else "保存", enabled = !saving, onClick = { save() })
        }
    }

    if (confirmDelete && editing != null) {
        JarvisDialog(title = "删除定时任务", onDismiss = { confirmDelete = false }) {
            Text("删除这个定时任务？", fontSize = 13.sp, color = JarvisText)
            Spacer(Modifier.height(14.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                GhostButton("取消", onClick = { confirmDelete = false })
                Spacer(Modifier.width(8.dp))
                PrimaryButton("删除", onClick = {
                    confirmDelete = false
                    scope.launch {
                        client.deleteJson("/api/v1/crons/${URLEncoder.encode(editing.optString("id"), "UTF-8")}")
                            .onSuccess { onSaved("已删除") }
                            .onFailure { error = "删除失败：${it.message}" }
                    }
                })
            }
        }
    }
}

@Composable
private fun CronArchiveModal(client: PolarisClient, cronId: String, onDismiss: () -> Unit) {
    var records by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var loaded by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    LaunchedEffect(cronId) {
        client.getJson("/api/v1/crons/${URLEncoder.encode(cronId, "UTF-8")}/archive?limit=20")
            .onSuccess {
                records = it.optJSONArray("records")?.objects() ?: emptyList()
                loaded = true
            }
            .onFailure {
                error = it.message ?: "加载失败"
                loaded = true
            }
    }
    JarvisDialog(title = "任务记录", onDismiss = onDismiss) {
        if (!loaded) {
            EmptyNote("正在加载…")
        } else if (error.isNotBlank()) {
            HintText("加载失败：$error", error = true)
        } else if (records.isEmpty()) {
            TaskEmpty("还没有执行记录")
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                records.forEach { r ->
                    val shape = RoundedCornerShape(10.dp)
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(shape)
                            .border(1.dp, JarvisLine, shape)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                    ) {
                        val timeText = buildString {
                            append(formatTaskTime(r.optString("at")))
                            if (r.optBoolean("isError")) append(" · 失败")
                            if (r.optBoolean("silent")) append(" · 静默")
                        }
                        Text(timeText, fontSize = 11.5.sp, color = JarvisMuted)
                        Spacer(Modifier.height(4.dp))
                        val response = r.str("response").ifBlank { if (r.optBoolean("silent")) "（静默，无提醒）" else "（无输出）" }
                        Text(response, fontSize = 12.5.sp, lineHeight = 19.sp, color = JarvisText)
                        val request = r.str("request")
                        if (request.isNotBlank()) {
                            Spacer(Modifier.height(6.dp))
                            Text("任务请求", fontSize = 11.5.sp, color = JarvisMuted)
                            Spacer(Modifier.height(4.dp))
                            val preShape = RoundedCornerShape(8.dp)
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(preShape)
                                    .background(JarvisCanvas)
                                    .padding(horizontal = 8.dp, vertical = 6.dp),
                            ) {
                                Text(request, fontSize = 11.5.sp, lineHeight = 17.sp, color = JarvisText)
                            }
                        }
                    }
                }
            }
        }
    }
}

/* ---------------- 账本 ---------------- */

private fun ledgerMoney(n: Double): String {
    val fmt = java.text.DecimalFormat("#,##0.00")
    return "¥" + fmt.format(n)
}

private fun ledgerShortTime(iso: String?): String {
    val dt = parseIsoLocal(iso) ?: return ""
    return "%02d-%02d %02d:%02d".format(dt.monthValue, dt.dayOfMonth, dt.hour, dt.minute)
}

private fun ledgerSourceLabels(e: JSONObject): List<String> {
    val labels = mutableListOf<String>()
    val sources = e.optJSONArray("sources")?.objects() ?: emptyList()
    for (s in sources) {
        val kind = s.str("kind")
        val label = when (kind) {
            "sms_received" -> "银行短信"
            "payment_notification" -> s.str("app").ifBlank { "支付通知" }
            "manual" -> "手动"
            else -> s.str("app").ifBlank { kind }
        }
        if (label.isNotBlank() && label !in labels) labels.add(label)
    }
    if (labels.isEmpty() && e.str("channelLabel").isNotBlank()) labels.add(e.str("channelLabel"))
    return labels
}

@Composable
fun LedgerScreen(client: PolarisClient, onBack: () -> Unit) {
    val scope = rememberCoroutineScope()
    val currentMonth = remember { localDateKey(LocalDate.now()).take(7) }
    var month by remember { mutableStateOf(currentMonth) }
    var data by remember { mutableStateOf<JSONObject?>(null) }
    var error by remember { mutableStateOf("") }

    fun load(m: String = month) {
        scope.launch {
            client.getJson("/api/v1/ledger?month=${URLEncoder.encode(m, "UTF-8")}")
                .onSuccess {
                    data = it
                    val mk = it.str("month")
                    if (mk.isNotBlank()) month = mk
                    error = ""
                }
                .onFailure { error = it.message ?: "加载失败" }
        }
    }
    LaunchedEffect(Unit) { load() }

    fun shiftMonth(delta: Int) {
        val (y, m) = month.split("-").map { it.toIntOrNull() ?: 0 }
        var ny = y
        var nm = m + delta
        if (nm < 1) { nm = 12; ny -= 1 }
        if (nm > 12) { nm = 1; ny += 1 }
        val next = "%04d-%02d".format(ny, nm)
        if (next <= currentMonth) {
            month = next
            load(next)
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .background(JarvisCanvas)
            .statusBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 12.dp),
    ) {
        PageHead(
            title = "账本",
            subtitle = "支付通知与银行短信自动记账",
            onBack = onBack,
            actions = { IconSquareButton(Icons.Outlined.Refresh, "刷新") { load() } },
        )
        Spacer(Modifier.height(10.dp))
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            GhostButton("‹", compact = true, onClick = { shiftMonth(-1) })
            val parts = month.split("-")
            val y = parts.getOrNull(0)?.toIntOrNull() ?: 0
            val m = parts.getOrNull(1)?.toIntOrNull() ?: 0
            Text(
                "${y}年${m}月",
                modifier = Modifier.weight(1f),
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                color = JarvisText,
                textAlign = androidx.compose.ui.text.style.TextAlign.Center,
            )
            val atLatest = month >= currentMonth
            Box(Modifier.alpha(if (atLatest) 0.35f else 1f)) {
                GhostButton("›", compact = true, onClick = { if (!atLatest) shiftMonth(1) })
            }
        }
        Spacer(Modifier.height(10.dp))
        if (error.isNotBlank()) HintText("加载失败：$error", error = true)
        val d = data
        val summary = d?.optJSONObject("summary") ?: JSONObject()
        val expense = summary.optDouble("expense", 0.0)
        val income = summary.optDouble("income", 0.0)
        val count = summary.optInt("count", 0)
        val daysInMonth = runCatching { java.time.YearMonth.of(
            month.take(4).toIntOrNull() ?: 2026,
            month.drop(5).toIntOrNull() ?: 1,
        ).lengthOfMonth() }.getOrDefault(30)
        val dayCount = if (month == currentMonth) LocalDate.now().dayOfMonth else daysInMonth
        val avg = if (dayCount > 0) expense / dayCount else 0.0
        Column(verticalArrangement = Arrangement.spacedBy(9.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
                StatCard("支出", ledgerMoney(expense), Modifier.weight(1f), valueColor = JarvisGreen)
                StatCard("收入", ledgerMoney(income), Modifier.weight(1f), valueColor = JarvisAmber)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
                StatCard("笔数", "$count 笔", Modifier.weight(1f))
                StatCard("日均支出", ledgerMoney(avg), Modifier.weight(1f))
            }
        }
        val budget = d?.optJSONObject("budget")
        if (budget != null && budget.optDouble("monthly", 0.0) > 0) {
            Spacer(Modifier.height(10.dp))
            val exceeded = budget.optBoolean("exceeded")
            val cardShape = RoundedCornerShape(12.dp)
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(cardShape)
                    .background(JarvisCard)
                    .border(1.dp, if (exceeded) Color(0x73A33A2B) else JarvisLine, cardShape)
                    .padding(horizontal = 12.dp, vertical = 11.dp),
            ) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(
                        if (exceeded) "本月预算 · 已超支" else "本月预算",
                        fontSize = 12.sp,
                        color = if (exceeded) JarvisDanger else JarvisMuted,
                        fontWeight = if (exceeded) FontWeight.SemiBold else FontWeight.Normal,
                    )
                    Text(
                        "${ledgerMoney(budget.optDouble("spent", 0.0))} / ${ledgerMoney(budget.optDouble("monthly", 0.0))}（${budget.optInt("percent", 0)}%）",
                        fontSize = 12.sp,
                        color = JarvisMuted,
                    )
                }
                Spacer(Modifier.height(7.dp))
                val trackShape = RoundedCornerShape(999.dp)
                Box(Modifier.fillMaxWidth().height(9.dp).clip(trackShape).background(Color(0xFFECE9DF))) {
                    Box(
                        Modifier
                            .fillMaxWidth((budget.optInt("percent", 0).coerceIn(0, 100)) / 100f)
                            .height(9.dp)
                            .clip(trackShape)
                            .background(if (exceeded) JarvisDanger else JarvisGreenSoft),
                    )
                }
                Spacer(Modifier.height(6.dp))
                val spent = budget.optDouble("spent", 0.0)
                val monthly = budget.optDouble("monthly", 0.0)
                Text(
                    if (exceeded) "超支 ${ledgerMoney(spent - monthly)}" else "还剩 ${ledgerMoney(monthly - spent)}",
                    fontSize = 11.5.sp,
                    color = JarvisMuted,
                )
            }
        }
        SectionTitle("分类")
        val byCategory = summary.optJSONObject("byCategory")
        val cats = if (byCategory != null) {
            byCategory.keys().asSequence().mapNotNull { key ->
                val obj = byCategory.optJSONObject(key) ?: byCategory.opt(key)
                when (obj) {
                    is JSONObject -> key to obj.optDouble("total", 0.0)
                    is Number -> key to obj.toDouble()
                    else -> null
                }
            }.sortedByDescending { it.second }.toList()
        } else emptyList()
        if (cats.isEmpty()) {
            TaskEmpty("这个月还没有支出记录")
        } else {
            val maxTotal = cats.first().second.coerceAtLeast(1.0)
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                cats.forEach { (name, total) ->
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(name, fontSize = 12.sp, color = JarvisMuted, modifier = Modifier.width(84.dp), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        val trackShape = RoundedCornerShape(999.dp)
                        Box(Modifier.weight(1f).height(9.dp).clip(trackShape).background(Color(0xFFECE9DF))) {
                            Box(
                                Modifier
                                    .fillMaxWidth((total / maxTotal).toFloat().coerceIn(0.04f, 1f))
                                    .height(9.dp)
                                    .clip(trackShape)
                                    .background(JarvisGreenSoft),
                            )
                        }
                        Spacer(Modifier.width(8.dp))
                        Text(ledgerMoney(total), fontSize = 11.sp, color = JarvisMuted, modifier = Modifier.width(92.dp), textAlign = androidx.compose.ui.text.style.TextAlign.End)
                    }
                }
            }
        }
        SectionTitle("明细")
        val entries = d?.optJSONArray("entries")?.objects() ?: emptyList()
        if (entries.isEmpty()) {
            TaskEmpty("这个月没有账目")
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(7.dp)) {
                entries.forEach { e ->
                    val shape = RoundedCornerShape(12.dp)
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(shape)
                            .background(JarvisCard)
                            .border(1.dp, JarvisLine, shape)
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            val isIncome = e.str("direction") == "income"
                            Text(
                                e.str("merchant").ifBlank { e.str("channelLabel").ifBlank { if (isIncome) "收入" else "消费" } },
                                fontSize = 13.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = JarvisText,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Spacer(Modifier.height(3.dp))
                            val sub = listOf(
                                ledgerShortTime(e.str("time")),
                                listOf(e.str("category"), e.str("detail")).filter { it.isNotBlank() }.joinToString("/"),
                                ledgerSourceLabels(e).joinToString(" + "),
                                e.str("note"),
                            ).filter { it.isNotBlank() }.joinToString(" · ")
                            Text(sub, fontSize = 11.sp, lineHeight = 15.sp, color = JarvisMuted)
                        }
                        Spacer(Modifier.width(10.dp))
                        val isIncome = e.str("direction") == "income"
                        Text(
                            (if (isIncome) "+" else "-") + ledgerMoney(e.optDouble("amount", 0.0)),
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = if (isIncome) JarvisAmber else JarvisText,
                        )
                    }
                }
            }
        }
        Spacer(Modifier.height(18.dp))
    }
}

/* ---------------- 后台任务 ---------------- */

@Composable
fun TasksScreen(client: PolarisClient, onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var tasks by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var error by remember { mutableStateOf("") }
    var loaded by remember { mutableStateOf(false) }

    fun load() {
        scope.launch {
            client.getJson("/api/tasks?limit=50")
                .onSuccess {
                    tasks = it.optJSONObject("data")?.optJSONArray("tasks")?.objects() ?: emptyList()
                    error = ""
                    loaded = true
                }
                .onFailure {
                    error = it.message ?: "加载失败"
                    loaded = true
                }
        }
    }
    LaunchedEffect(Unit) { load() }

    Column(
        Modifier
            .fillMaxSize()
            .background(JarvisCanvas)
            .statusBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 12.dp),
    ) {
        PageHead(
            title = "任务",
            subtitle = if (tasks.isNotEmpty()) "${tasks.size} 条后台任务" else "暂无后台任务",
            onBack = onBack,
            actions = { IconSquareButton(Icons.Outlined.Refresh, "刷新") { load() } },
        )
        Spacer(Modifier.height(14.dp))
        if (error.isNotBlank()) HintText("加载失败：$error", error = true)
        if (loaded && tasks.isEmpty() && error.isBlank()) TaskEmpty("还没有后台任务")
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            tasks.sortedByDescending { it.str("createdAt") }.forEach { t ->
                TaskCard(t) {
                    scope.launch {
                        val id = URLEncoder.encode(t.str("taskId"), "UTF-8")
                        client.postJson("/api/tasks/$id/cancel")
                            .onSuccess { showToast(context, "已取消"); load() }
                            .onFailure { showToast(context, "取消失败：${it.message}") }
                    }
                }
            }
        }
        Spacer(Modifier.height(18.dp))
    }
}

@Composable
private fun TaskCard(task: JSONObject, onCancel: () -> Unit) {
    val status = task.str("status")
    val bg: Color
    val fg: Color
    val label: String
    when (status) {
        "queued" -> { bg = Color(0xFFE9EEF5); fg = Color(0xFF45617F); label = "排队中" }
        "running" -> { bg = Color(0xFFE6F1EA); fg = JarvisGreen; label = "执行中" }
        "finished" -> { bg = Color(0xFFE6F1EA); fg = JarvisGreen; label = "已完成" }
        "failed" -> { bg = Color(0xFFFBE9E7); fg = JarvisDanger; label = "失败" }
        "cancelled" -> { bg = Color(0xFFEFEDE5); fg = Color(0xFF858B85); label = "已取消" }
        "interrupted" -> { bg = Color(0xFFF7EDDA); fg = Color(0xFF94651E); label = "已中断" }
        else -> { bg = Color(0xFFEFEDE5); fg = Color(0xFF7C837D); label = status.ifBlank { "未知" } }
    }
    val shape = RoundedCornerShape(12.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, shape)
            .padding(11.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            StatusPill(label, bg, fg)
            Spacer(Modifier.weight(1f))
            val created = formatTaskTime(task.str("createdAt"))
            if (created.isNotBlank()) Text(created, fontSize = 10.5.sp, color = JarvisMuted)
        }
        Spacer(Modifier.height(6.dp))
        Text(
            task.str("prompt").ifBlank { "（无内容）" },
            fontSize = 13.sp,
            lineHeight = 19.sp,
            color = JarvisText,
            maxLines = 4,
            overflow = TextOverflow.Ellipsis,
        )
        val err = task.str("error")
        if (err.isNotBlank()) {
            Spacer(Modifier.height(4.dp))
            Text(err, fontSize = 11.5.sp, color = JarvisDanger, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if (status == "queued" || status == "running") {
            Spacer(Modifier.height(8.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                GhostButton("取消", onClick = onCancel)
            }
        }
    }
}
