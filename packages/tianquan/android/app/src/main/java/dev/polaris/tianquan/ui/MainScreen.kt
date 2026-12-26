package dev.polaris.tianquan.ui

import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CalendarMonth
import androidx.compose.material.icons.filled.Chat
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.TaskAlt
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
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
import java.time.LocalDateTime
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

    Column(Modifier.fillMaxSize()) {
        androidx.compose.foundation.layout.Box(Modifier.weight(1f)) {
            when (tab) {
                "chat" -> ChatScreen(messages, connected, onSend, onLogout)
                "tasks" -> TasksScreen(client)
                "schedules" -> SchedulesScreen(client)
                "approvals" -> ApprovalsScreen(client)
                "settings" -> SettingsScreen(client, prefs, onLogout)
            }
        }
        NavigationBar(containerColor = Color.White) {
            NavItem("会话", Icons.Default.Chat, tab == "chat") { tab = "chat" }
            NavItem("任务", Icons.Default.TaskAlt, tab == "tasks") { tab = "tasks" }
            NavItem("日程", Icons.Default.CalendarMonth, tab == "schedules") { tab = "schedules" }
            NavItem("审批", Icons.Default.CheckCircle, tab == "approvals") { tab = "approvals" }
            NavItem("设置", Icons.Default.Settings, tab == "settings") { tab = "settings" }
        }
    }
}

@Composable
private fun RowScope.NavItem(label: String, icon: androidx.compose.ui.graphics.vector.ImageVector, selected: Boolean, onClick: () -> Unit) {
    NavigationBarItem(
        selected = selected,
        onClick = onClick,
        icon = { Icon(icon, contentDescription = label) },
        label = { Text(label, style = MaterialTheme.typography.labelSmall) },
        colors = NavigationBarItemDefaults.colors(
            selectedIconColor = JarvisGreen,
            selectedTextColor = JarvisGreen,
            indicatorColor = Color(0xFFDDEDE6),
            unselectedIconColor = JarvisMuted,
            unselectedTextColor = JarvisMuted,
        ),
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ScreenScaffold(title: String, content: @Composable (Modifier) -> Unit) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(title) },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.primary,
                    titleContentColor = androidx.compose.ui.graphics.Color.White,
                ),
            )
        },
    ) { padding ->
        content(Modifier.padding(padding))
    }
}

/* ---------------- 任务 ---------------- */
@Composable
private fun TasksScreen(client: PolarisClient) {
    val scope = rememberCoroutineScope()
    var taskItems by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var prompt by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }

    fun load() {
        scope.launch {
            client.getJson("/api/tasks")
                .onSuccess { taskItems = it.optJSONArray("tasks")?.objects() ?: emptyList() }
                .onFailure { error = it.message ?: "加载失败" }
        }
    }
    LaunchedEffect(Unit) { load() }

    ScreenScaffold("任务") { modifier ->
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
private fun SchedulesScreen(client: PolarisClient) {
    val scope = rememberCoroutineScope()
    var scheduleItems by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var title by remember { mutableStateOf("") }
    var start by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }

    fun load() {
        scope.launch {
            client.getJson("/api/schedules")
                .onSuccess { scheduleItems = it.optJSONArray("schedules")?.objects() ?: emptyList() }
                .onFailure { error = it.message ?: "加载失败" }
        }
    }
    LaunchedEffect(Unit) { load() }

    ScreenScaffold("日程") { modifier ->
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
                        client.postJson("/api/schedules", JSONObject().put("title", title.trim()).put("startAt", iso))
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
                                    client.postJson("/api/schedules/${item.optString("id")}/done")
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
private fun ApprovalsScreen(client: PolarisClient) {
    val scope = rememberCoroutineScope()
    var approvalItems by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var error by remember { mutableStateOf("") }

    fun load() {
        scope.launch {
            client.getJson("/api/approvals")
                .onSuccess { approvalItems = it.optJSONArray("approvals")?.objects() ?: emptyList() }
                .onFailure { error = it.message ?: "加载失败" }
        }
    }
    LaunchedEffect(Unit) { load() }

    ScreenScaffold("审批") { modifier ->
        Column(modifier.fillMaxSize().padding(14.dp)) {
            if (error.isNotBlank()) Text(error, color = MaterialTheme.colorScheme.error)
            if (approvalItems.isEmpty()) {
                Text("没有待审批的操作。", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            LazyColumn(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(approvalItems) { item ->
                    Card(Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(14.dp)) {
                            Text(item.optString("tool"), style = MaterialTheme.typography.titleSmall)
                            Text(
                                item.optJSONObject("args")?.toString()?.take(400) ?: "",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Row(Modifier.padding(top = 8.dp)) {
                                Button(onClick = {
                                    scope.launch {
                                        client.postJson(
                                            "/api/approvals/${item.optString("approvalId")}/decision",
                                            JSONObject().put("approve", true),
                                        )
                                        load()
                                    }
                                }) { Text("允许") }
                                Spacer(Modifier.width(8.dp))
                                TextButton(onClick = {
                                    scope.launch {
                                        client.postJson(
                                            "/api/approvals/${item.optString("approvalId")}/decision",
                                            JSONObject().put("approve", false),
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
