package dev.polaris.tianquan.ui

import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Apps
import androidx.compose.material.icons.filled.BarChart
import androidx.compose.material.icons.filled.CalendarMonth
import androidx.compose.material.icons.filled.Chat
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.TaskAlt
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import dev.polaris.tianquan.PolarisApplication
import dev.polaris.tianquan.data.AppPrefs
import dev.polaris.tianquan.data.ChatMessage
import dev.polaris.tianquan.net.PolarisClient
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.time.Instant
import java.time.LocalDateTime
import java.time.YearMonth
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private fun JSONArray.objects(): List<JSONObject> =
    (0 until length()).mapNotNull { optJSONObject(it) }

@Composable
fun MainScreen(
    client: PolarisClient,
    prefs: AppPrefs,
    messages: List<ChatMessage>,
    connected: Boolean,
    onSend: (String) -> Unit,
    onLogout: () -> Unit,
) {
    var tab by remember { mutableStateOf("chat") }
    var subpage by remember { mutableStateOf<String?>(null) }

    Column(Modifier.fillMaxSize()) {
        androidx.compose.foundation.layout.Box(Modifier.weight(1f)) {
            when (tab) {
                "chat" -> ChatScreen(messages, connected, onSend, onLogout)
                "apps" -> when (subpage) {
                    "schedules" -> SchedulesScreen(client) { subpage = null }
                    "cron" -> CronScreen(client) { subpage = null }
                    "tasks" -> TasksScreen(client) { subpage = null }
                    "approvals" -> ApprovalsScreen(client) { subpage = null }
                    else -> AppsScreen { subpage = it }
                }
                "usage" -> UsageScreen(client)
                "settings" -> SettingsScreen(client, prefs, onLogout)
            }
        }
        BottomNav(tab) { selected ->
            tab = selected
            if (selected == "apps") subpage = null
        }
    }
}

@Composable
private fun BottomNav(tab: String, onSelect: (String) -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .background(Color.White)
            .windowInsetsPadding(WindowInsets.navigationBars),
    ) {
        Row(Modifier.fillMaxWidth().height(52.dp)) {
            NavItem("会话", Icons.Default.Chat, tab == "chat") { onSelect("chat") }
            NavItem("应用", Icons.Default.Apps, tab == "apps") { onSelect("apps") }
            NavItem("用量", Icons.Default.BarChart, tab == "usage") { onSelect("usage") }
            NavItem("设置", Icons.Default.Settings, tab == "settings") { onSelect("settings") }
        }
    }
}

@Composable
private fun RowScope.NavItem(label: String, icon: ImageVector, selected: Boolean, onClick: () -> Unit) {
    Column(
        modifier = Modifier
            .weight(1f)
            .fillMaxHeight()
            .clickable(onClick = onClick),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            icon,
            contentDescription = label,
            tint = if (selected) JarvisGreen else JarvisMuted,
            modifier = Modifier.size(22.dp),
        )
        Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            color = if (selected) JarvisGreen else JarvisMuted,
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ScreenScaffold(title: String, onBack: (() -> Unit)? = null, content: @Composable (Modifier) -> Unit) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title) },
                navigationIcon = {
                    if (onBack != null) {
                        IconButton(onClick = onBack) {
                            Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                        }
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.primary,
                    titleContentColor = Color.White,
                    navigationIconContentColor = Color.White,
                ),
            )
        },
    ) { padding ->
        content(Modifier.padding(padding))
    }
}

/* ---------------- 应用 ---------------- */
@Composable
private fun AppsScreen(onOpen: (String) -> Unit) {
    ScreenScaffold("应用") { modifier ->
        Column(modifier.fillMaxSize().padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                AppTile("日程", "安排 · 提醒", Icons.Default.CalendarMonth, Modifier.weight(1f)) { onOpen("schedules") }
                AppTile("定时任务", "自动执行", Icons.Default.Schedule, Modifier.weight(1f)) { onOpen("cron") }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                AppTile("任务", "后台任务", Icons.Default.TaskAlt, Modifier.weight(1f)) { onOpen("tasks") }
                AppTile("审批", "待我确认", Icons.Default.CheckCircle, Modifier.weight(1f)) { onOpen("approvals") }
            }
        }
    }
}

@Composable
private fun AppTile(title: String, subtitle: String, icon: ImageVector, modifier: Modifier = Modifier, onClick: () -> Unit) {
    Card(modifier = modifier.clickable(onClick = onClick)) {
        Column(Modifier.fillMaxWidth().padding(16.dp)) {
            Icon(icon, contentDescription = null, tint = JarvisGreen, modifier = Modifier.size(28.dp))
            Spacer(Modifier.height(10.dp))
            Text(title, style = MaterialTheme.typography.titleMedium)
            Text(subtitle, style = MaterialTheme.typography.labelSmall, color = JarvisMuted)
        }
    }
}

/* ---------------- 用量 ---------------- */
@Composable
private fun UsageScreen(client: PolarisClient) {
    var summary by remember { mutableStateOf<JSONObject?>(null) }
    var error by remember { mutableStateOf("") }
    val month = remember { YearMonth.now() }
    val zone = remember { ZoneId.systemDefault() }

    LaunchedEffect(Unit) {
        val from = month.atDay(1).atStartOfDay(zone).toInstant().toString()
        val to = month.plusMonths(1).atDay(1).atStartOfDay(zone).toInstant().toString()
        val query = "from=${URLEncoder.encode(from, "UTF-8")}&to=${URLEncoder.encode(to, "UTF-8")}&messageLimit=20"
        client.getJson("/api/v1/usage/summary?$query")
            .onSuccess { summary = it.optJSONObject("summary") }
            .onFailure { error = it.message ?: "加载失败" }
    }

    ScreenScaffold("用量") { modifier ->
        Column(modifier.fillMaxSize().padding(14.dp)) {
            if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)
            val s = summary
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(14.dp)) {
                    Text("本月用量 · $month", style = MaterialTheme.typography.titleSmall)
                    Spacer(Modifier.height(8.dp))
                    UsageRow("对话轮数", (s?.optInt("messageTotal") ?: 0).toString())
                    UsageRow("LLM 调用", (s?.optInt("llmCalls") ?: 0).toString())
                    UsageRow("输入 tokens", (s?.optInt("inputTokens") ?: 0).toString())
                    UsageRow("输出 tokens", (s?.optInt("outputTokens") ?: 0).toString())
                    UsageRow("缓存读", (s?.optInt("cacheReadTokens") ?: 0).toString())
                    UsageRow("缓存写", (s?.optInt("cacheWriteTokens") ?: 0).toString())
                    val pricing = s?.optJSONObject("pricing")
                    if (pricing != null && s.has("estimatedCost")) {
                        val symbol = if (pricing.optString("currency") == "CNY") "¥" else "$"
                        UsageRow("估算费用", symbol + "%.3f".format(s.optDouble("estimatedCost", 0.0)))
                    }
                }
            }
            Spacer(Modifier.height(10.dp))
            Text("最近对话", style = MaterialTheme.typography.titleSmall)
            val records = s?.optJSONArray("messages")?.objects() ?: emptyList()
            LazyColumn(
                Modifier.fillMaxWidth().weight(1f).padding(top = 6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                items(records) { row ->
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(12.dp)) {
                            Text(
                                row.optString("preview").ifBlank { "对话（无预览）" },
                                style = MaterialTheme.typography.bodySmall,
                                maxLines = 2,
                            )
                            Text(
                                "${row.optString("firstTs").take(16).replace("T", " ")} · ${row.optInt("calls")} 次调用 · ${row.optInt("totalTokens")} tok",
                                style = MaterialTheme.typography.labelSmall,
                                color = JarvisMuted,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun UsageRow(label: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 2.dp), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(label, style = MaterialTheme.typography.bodySmall, color = JarvisMuted)
        Text(value, style = MaterialTheme.typography.bodySmall)
    }
}

/* ---------------- 定时任务 ---------------- */
@Composable
private fun CronScreen(client: PolarisClient, onBack: () -> Unit) {
    val scope = rememberCoroutineScope()
    var jobs by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var prompt by remember { mutableStateOf("") }
    var hour by remember { mutableStateOf("8") }
    var minute by remember { mutableStateOf("0") }
    var error by remember { mutableStateOf("") }

    fun load() {
        scope.launch {
            client.getJson("/api/v1/tasks")
                .onSuccess { jobs = it.optJSONArray("crons")?.objects() ?: emptyList() }
                .onFailure { error = it.message ?: "加载失败" }
        }
    }
    LaunchedEffect(Unit) { load() }

    ScreenScaffold("定时任务", onBack) { modifier ->
        Column(modifier.fillMaxSize().padding(14.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    value = prompt,
                    onValueChange = { prompt = it },
                    placeholder = { Text("每天要 Polaris 做什么？") },
                    modifier = Modifier.weight(1f),
                    maxLines = 3,
                )
                Spacer(Modifier.width(6.dp))
                OutlinedTextField(
                    value = hour,
                    onValueChange = { hour = it },
                    placeholder = { Text("时") },
                    modifier = Modifier.width(60.dp),
                    singleLine = true,
                )
                Spacer(Modifier.width(6.dp))
                OutlinedTextField(
                    value = minute,
                    onValueChange = { minute = it },
                    placeholder = { Text("分") },
                    modifier = Modifier.width(60.dp),
                    singleLine = true,
                )
            }
            Spacer(Modifier.height(8.dp))
            Button(
                enabled = prompt.isNotBlank(),
                onClick = {
                    val h = hour.trim().toIntOrNull()
                    val m = minute.trim().toIntOrNull() ?: 0
                    if (h == null || h !in 0..23 || m !in 0..59) {
                        error = "时间要 0-23 时 / 0-59 分"
                        return@Button
                    }
                    scope.launch {
                        val schedule = JSONObject().put("hour", h).put("minute", m)
                        client.postJson(
                            "/api/v1/crons",
                            JSONObject()
                                .put("prompt", prompt.trim())
                                .put("enabled", true)
                                .put("schedule", schedule),
                        )
                            .onSuccess { prompt = ""; error = ""; load() }
                            .onFailure { error = it.message ?: "创建失败" }
                    }
                },
            ) { Text("添加定时任务") }
            if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)
            LazyColumn(
                Modifier.fillMaxWidth().weight(1f).padding(top = 10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(jobs) { job ->
                    Card(Modifier.fillMaxWidth()) {
                        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(
                                    job.optString("summary").ifBlank { job.optString("prompt") },
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                                Text(
                                    "${job.optString("scheduleText").ifBlank { "未设置时间" }} · ${if (job.optBoolean("enabled")) "启用" else "停用"}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = JarvisMuted,
                                )
                            }
                            TextButton(onClick = {
                                scope.launch {
                                    val id = URLEncoder.encode(job.optString("id"), "UTF-8")
                                    client.deleteJson("/api/v1/crons/$id")
                                    load()
                                }
                            }) { Text("删除") }
                        }
                    }
                }
            }
        }
    }
}

/* ---------------- 任务 ---------------- */
@Composable
private fun TasksScreen(client: PolarisClient, onBack: () -> Unit) {
    val scope = rememberCoroutineScope()
    var taskItems by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var prompt by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }

    fun load() {
        scope.launch {
            // 后台任务是北极星原生能力（v1 前端没有这个页面），仍走 /api/tasks，载荷在 data 里
            client.getJson("/api/tasks")
                .onSuccess { taskItems = it.optJSONObject("data")?.optJSONArray("tasks")?.objects() ?: emptyList() }
                .onFailure { error = it.message ?: "加载失败" }
        }
    }
    LaunchedEffect(Unit) { load() }

    ScreenScaffold("任务", onBack) { modifier ->
        Column(modifier.fillMaxSize().padding(14.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    value = prompt,
                    onValueChange = { prompt = it },
                    placeholder = { Text("后台任务：要 Polaris 做什么？") },
                    modifier = Modifier.weight(1f),
                    maxLines = 4,
                )
                Spacer(Modifier.width(8.dp))
                Button(
                    enabled = prompt.isNotBlank(),
                    onClick = {
                        val text = prompt.trim()
                        scope.launch {
                            client.postJson("/api/tasks", JSONObject().put("prompt", text))
                                .onSuccess { prompt = ""; load() }
                                .onFailure { error = it.message ?: "创建失败" }
                        }
                    },
                ) { Text("创建") }
            }
            if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)
            LazyColumn(Modifier.fillMaxSize().padding(top = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(taskItems) { task ->
                    TaskCard(client, task) { load() }
                }
            }
        }
    }
}

@Composable
private fun TaskCard(client: PolarisClient, task: JSONObject, refresh: () -> Unit) {
    val scope = rememberCoroutineScope()
    val status = task.optString("status")
    Card(Modifier.fillMaxWidth()) {
        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(task.optString("prompt"), style = MaterialTheme.typography.bodyMedium)
                Text(
                    "$status · ${task.optString("createdAt").take(19)}",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (status == "queued" || status == "running") {
                TextButton(onClick = {
                    scope.launch {
                        client.postJson("/api/tasks/${task.optString("taskId")}/cancel")
                        refresh()
                    }
                }) { Text("取消") }
            }
        }
    }
}

/* ---------------- 日程 ---------------- */
@Composable
private fun SchedulesScreen(client: PolarisClient, onBack: () -> Unit) {
    val scope = rememberCoroutineScope()
    var scheduleItems by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var title by remember { mutableStateOf("") }
    var start by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }

    fun load() {
        scope.launch {
            client.getJson("/api/v1/tasks")
                .onSuccess { scheduleItems = it.optJSONArray("schedules")?.objects() ?: emptyList() }
                .onFailure { error = it.message ?: "加载失败" }
        }
    }
    LaunchedEffect(Unit) { load() }

    ScreenScaffold("日程", onBack) { modifier ->
        Column(modifier.fillMaxSize().padding(14.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    value = title,
                    onValueChange = { title = it },
                    placeholder = { Text("标题") },
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                OutlinedTextField(
                    value = start,
                    onValueChange = { start = it },
                    placeholder = { Text("2026-12-04 10:00") },
                    modifier = Modifier.weight(1f),
                    singleLine = true,
                )
            }
            Spacer(Modifier.height(8.dp))
            Button(
                enabled = title.isNotBlank() && start.isNotBlank(),
                onClick = {
                    val iso = runCatching {
                        LocalDateTime.parse(start.trim(), DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")).toString()
                    }.getOrNull()
                    if (iso == null) {
                        error = "时间格式应为 YYYY-MM-DD HH:mm"
                        return@Button
                    }
                    scope.launch {
                        client.postJson("/api/v1/schedules", JSONObject().put("title", title.trim()).put("startAt", iso))
                            .onSuccess { title = ""; start = ""; load() }
                            .onFailure { error = it.message ?: "创建失败" }
                    }
                },
            ) { Text("添加日程") }
            if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)
            LazyColumn(Modifier.fillMaxSize().padding(top = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(scheduleItems) { item ->
                    Card(Modifier.fillMaxWidth()) {
                        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(item.optString("title"), style = MaterialTheme.typography.bodyMedium)
                                Text(
                                    "${item.optString("startAt").take(16)} · ${item.optString("status")}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            TextButton(onClick = {
                                scope.launch {
                                    val id = URLEncoder.encode(item.optString("id"), "UTF-8")
                                    client.putJson("/api/v1/schedules/$id", JSONObject().put("status", "done"))
                                    load()
                                }
                            }) { Text("完成") }
                        }
                    }
                }
            }
        }
    }
}

/* ---------------- 审批 ---------------- */
@Composable
private fun ApprovalsScreen(client: PolarisClient, onBack: () -> Unit) {
    val scope = rememberCoroutineScope()
    var approvalItems by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var error by remember { mutableStateOf("") }

    fun load() {
        scope.launch {
            client.getJson("/api/v1/admin/approvals")
                .onSuccess { approvalItems = it.optJSONArray("approvals")?.objects() ?: emptyList() }
                .onFailure { error = it.message ?: "加载失败" }
        }
    }
    LaunchedEffect(Unit) { load() }

    ScreenScaffold("审批", onBack) { modifier ->
        Column(modifier.fillMaxSize().padding(14.dp)) {
            if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)
            if (approvalItems.isEmpty()) {
                Text("没有待审批的操作。", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            LazyColumn(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(approvalItems) { item ->
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(14.dp)) {
                            Text(
                                item.optString("summary").ifBlank { item.optString("tool") },
                                style = MaterialTheme.typography.titleSmall,
                            )
                            Text(
                                item.optString("command").take(400),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Row(Modifier.padding(top = 8.dp)) {
                                Button(onClick = {
                                    scope.launch {
                                        val id = URLEncoder.encode(item.optString("id"), "UTF-8")
                                        client.postJson(
                                            "/api/v1/admin/approvals/$id/decide",
                                            JSONObject().put("decision", "allow"),
                                        )
                                        load()
                                    }
                                }) { Text("允许") }
                                Spacer(Modifier.width(8.dp))
                                TextButton(onClick = {
                                    scope.launch {
                                        val id = URLEncoder.encode(item.optString("id"), "UTF-8")
                                        client.postJson(
                                            "/api/v1/admin/approvals/$id/decide",
                                            JSONObject().put("decision", "deny"),
                                        )
                                        load()
                                    }
                                }) { Text("拒绝") }
                            }
                        }
                    }
                }
            }
        }
    }
}

/* ---------------- 设置 ---------------- */
@Composable
private fun SettingsScreen(client: PolarisClient, prefs: AppPrefs, onLogout: () -> Unit) {
    val app = LocalContext.current.applicationContext as PolarisApplication
    val scope = rememberCoroutineScope()
    var pairId by remember { mutableStateOf("") }
    var pairCode by remember { mutableStateOf("") }
    var pairStatus by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { }

    LaunchedEffect(pairId) {
        if (pairId.isBlank()) return@LaunchedEffect
        repeat(150) {
            delay(2000)
            client.pairingStatus(pairId).onSuccess { data ->
                val status = data.optString("status")
                pairStatus = status
                if (status == "approved") {
                    val token = data.optString("deviceToken")
                    val deviceId = data.optString("deviceId")
                    if (token.isNotBlank()) {
                        prefs.deviceToken = token
                        prefs.deviceId = deviceId
                        app.deviceClient.start()
                    }
                    return@LaunchedEffect
                }
                if (status == "expired" || status == "consumed") return@LaunchedEffect
            }.onFailure { error = it.message ?: "查询配对失败" }
        }
    }

    ScreenScaffold("设置") { modifier ->
        Column(modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("天枢：${prefs.serverUrl}", style = MaterialTheme.typography.bodyMedium)
            Text("账号：${prefs.username}", style = MaterialTheme.typography.bodyMedium)
            Text(
                if (prefs.deviceToken.isBlank()) "本机尚未配为执行设备" else "设备 ID：${prefs.deviceId}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Button(
                enabled = pairId.isBlank(),
                onClick = {
                    error = ""
                    pairCode = ""
                    pairStatus = ""
                    scope.launch {
                        client.requestPairing()
                            .onSuccess {
                                pairId = it.optString("pairId")
                                pairCode = it.optString("code")
                            }
                            .onFailure { error = it.message ?: "发起配对失败" }
                    }
                },
            ) { Text("配对本机为执行设备") }
            if (pairCode.isNotBlank()) {
                Text("配对码：$pairCode", style = MaterialTheme.typography.headlineSmall)
                Text(
                    if (pairStatus == "approved") "配对成功" else "请在已登录的控制端输入配对码（$pairStatus）",
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)

            Button(onClick = {
                val permissions = mutableListOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.READ_SMS)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) permissions.add(Manifest.permission.POST_NOTIFICATIONS)
                permissionLauncher.launch(permissions.toTypedArray())
            }) { Text("授予定位 / 短信 / 通知权限") }

            TextButton(onClick = {
                app.deviceClient.stop()
                onLogout()
            }) { Text("退出登录") }
        }
    }
}
