package dev.polaris.tianquan.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import dev.polaris.tianquan.PermissionHelper
import dev.polaris.tianquan.PolarisApplication
import dev.polaris.tianquan.data.AppPrefs
import dev.polaris.tianquan.native.AppUpdater
import dev.polaris.tianquan.net.PolarisClient
import dev.polaris.tianquan.notify.DeviceEventNotificationListener
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/* ---------------- 设置页 ---------------- */

@Composable
fun SettingsScreen(
    client: PolarisClient,
    prefs: AppPrefs,
    connected: Boolean,
    owner: Boolean,
    assistantName: String,
    onAssistantNameChange: (String) -> Unit,
    onOpenTools: () -> Unit,
    onOpenPersona: () -> Unit,
    onReconnect: () -> Unit,
    onLogout: () -> Unit,
    onSendTestNotification: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var me by remember { mutableStateOf<JSONObject?>(null) }
    var testMode by remember { mutableStateOf(true) }
    var voiceReply by remember { mutableStateOf(false) }
    var notifyOn by remember { mutableStateOf(true) }
    var listenerAccess by remember { mutableStateOf(DeviceEventNotificationListener.isEnabled(context)) }
    var smsGranted by remember { mutableStateOf(hasSmsPermissions(context)) }
    val smsPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        smsGranted = hasSmsPermissions(context)
        if (!smsGranted && result.isNotEmpty()) showToast(context, "短信权限未全部授予")
    }
    var locGranted by remember { mutableStateOf(PermissionHelper.hasLocation(context)) }
    val locPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        locGranted = PermissionHelper.hasLocation(context)
    }
    LaunchedEffect(Unit) {
        // 从系统设置页返回后自动刷新权限状态（不轮询重组，只在变化时更新）
        while (true) {
            delay(1200)
            val la = DeviceEventNotificationListener.isEnabled(context)
            if (la != listenerAccess) listenerAccess = la
            val sg = hasSmsPermissions(context)
            if (sg != smsGranted) smsGranted = sg
            val lg = PermissionHelper.hasLocation(context)
            if (lg != locGranted) locGranted = lg
        }
    }
    var devices by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var models by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var personaContent by remember { mutableStateOf<String?>(null) }
    var personaStatusStyle by remember { mutableStateOf("auto") }
    var personaStatusSuffix by remember { mutableStateOf("") }
    var updateStatus by remember { mutableStateOf("") }
    var updateInfo by remember { mutableStateOf<JSONObject?>(null) }
    var updateBusy by remember { mutableStateOf(false) }
    var pairingState by remember { mutableStateOf("") } // "" | pending | done
    var pairingCode by remember { mutableStateOf("") }
    var pairingMsg by remember { mutableStateOf("") }
    var pairedDeviceId by remember { mutableStateOf(prefs.deviceId) }

    var editingNickname by remember { mutableStateOf(false) }
    var nicknameInput by remember { mutableStateOf("") }
    var editingAssistantName by remember { mutableStateOf(false) }
    var assistantNameInput by remember { mutableStateOf("") }
    var showConnDialog by remember { mutableStateOf(false) }
    var serverInput by remember { mutableStateOf(prefs.serverUrl) }

    fun loadAll() {
        scope.launch {
            client.getJson("/api/v1/me").onSuccess { me = it }
            client.getJson("/api/v1/settings").onSuccess { data ->
                val settings = data.optJSONObject("settings") ?: JSONObject()
                val name = settings.optString("assistantName", "Jarvis")
                if (name.isNotBlank()) onAssistantNameChange(name)
                testMode = settings.optBoolean("testMode", true)
                voiceReply = settings.optBoolean("voiceReply", false)
                models = data.optJSONArray("models")?.objects() ?: emptyList()
            }
            client.getJson("/api/v1/devices").onSuccess { devices = it.optJSONArray("devices")?.objects() ?: emptyList() }
            client.getJson("/api/v1/persona").onSuccess {
                personaContent = it.optString("persona")
                val st = it.optJSONObject("status")
                personaStatusStyle = st?.optString("style")?.ifBlank { "auto" } ?: "auto"
                personaStatusSuffix = st?.optString("suffix").orEmpty()
            }
        }
    }
    LaunchedEffect(Unit) { loadAll() }

    // 配对本机为执行设备：申请配对码 → 轮询状态 → 批准后保存设备令牌并立即连接 /ws/device
    fun startPairing() {
        scope.launch {
            client.requestPairing()
                .onSuccess { data ->
                    pairingCode = data.optString("code")
                    val pairId = data.optString("pairId")
                    pairingState = "pending"
                    pairingMsg = "等待控制端批准…"
                    val deadline = System.currentTimeMillis() + data.optInt("expiresInSec", 300) * 1000L
                    while (pairingState == "pending" && System.currentTimeMillis() < deadline) {
                        delay(2000)
                        val st = client.pairingStatus(pairId).getOrNull() ?: continue
                        when (st.optString("status")) {
                            "approved" -> {
                                prefs.deviceId = st.optString("deviceId")
                                prefs.deviceToken = st.optString("deviceToken")
                                pairedDeviceId = prefs.deviceId
                                pairingState = "done"
                                pairingMsg = "配对成功，本机已作为执行设备上线"
                                runCatching { (context.applicationContext as PolarisApplication).deviceClient.start() }
                                return@launch
                            }
                            "expired", "consumed" -> {
                                pairingState = ""
                                showToast(context, "配对码已失效，请重新发起")
                                return@launch
                            }
                        }
                    }
                    if (pairingState == "pending") {
                        pairingState = ""
                        showToast(context, "配对超时，请重新发起")
                    }
                }
                .onFailure { showToast(context, "发起配对失败：${it.message ?: "未知错误"}") }
        }
    }

    fun openSystem(intent: Intent) {
        runCatching {
            context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }.onFailure { showToast(context, "无法打开系统设置") }
    }

    val versionName = remember {
        runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull() ?: "0.1.0"
    }

    Column(
        Modifier
            .fillMaxSize()
            .background(JarvisCanvas)
            .statusBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 12.dp),
    ) {
        PageHead(title = "设置")
        Spacer(Modifier.height(14.dp))

        /* 连接 */
        SectionHead("连接", trailing = { GhostButton("修改", compact = true, onClick = { serverInput = prefs.serverUrl; showConnDialog = true }) })
        SettingsCard {
            SettingRow("昵称", me?.str("nickname").orEmpty().ifBlank { "—" }) {
                if (editingNickname) {
                    InlineEdit(nicknameInput, { nicknameInput = it }, onSave = {
                        val name = nicknameInput.trim()
                        if (name.isEmpty()) {
                            showToast(context, "昵称不能为空")
                        } else {
                            scope.launch {
                                client.putJson("/api/v1/me", JSONObject().put("nickname", name))
                                    .onSuccess { me = it; editingNickname = false; showToast(context, "昵称已更新") }
                                    .onFailure { showToast(context, "修改失败：${it.message}") }
                            }
                        }
                    })
                } else {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(me?.str("nickname").orEmpty().ifBlank { "—" }, fontSize = 12.5.sp, color = JarvisText)
                        Spacer(Modifier.width(6.dp))
                        Text("✎", fontSize = 15.sp, color = JarvisText, modifier = Modifier.clickable {
                            nicknameInput = me?.str("nickname").orEmpty()
                            editingNickname = true
                        }.padding(horizontal = 4.dp))
                    }
                }
            }
            RowDivider()
            SettingRow("助手名字", assistantName.ifBlank { "Jarvis" }) {
                if (editingAssistantName) {
                    InlineEdit(assistantNameInput, { assistantNameInput = it }, onSave = {
                        val name = assistantNameInput.trim()
                        if (name.isEmpty()) {
                            showToast(context, "助手名字不能为空")
                        } else {
                            scope.launch {
                                client.putJson("/api/v1/settings", JSONObject().put("assistantName", name))
                                    .onSuccess { onAssistantNameChange(name); editingAssistantName = false; showToast(context, "助手名字已更新") }
                                    .onFailure { showToast(context, "修改失败：${it.message}") }
                            }
                        }
                    })
                } else {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(assistantName.ifBlank { "Jarvis" }, fontSize = 12.5.sp, color = JarvisText)
                        Spacer(Modifier.width(6.dp))
                        Text("✎", fontSize = 15.sp, color = JarvisText, modifier = Modifier.clickable {
                            assistantNameInput = assistantName.ifBlank { "Jarvis" }
                            editingAssistantName = true
                        }.padding(horizontal = 4.dp))
                    }
                }
            }
            RowDivider()
            SettingRow("账号", me?.str("account").orEmpty().ifBlank { "—" })
            RowDivider()
            SettingRow("ID", maskId(me?.str("accountId")))
            RowDivider()
            SettingRow("状态", if (connected) "已连接" else "连接中…")
            RowDivider()
            SettingRow("服务器", prefs.serverUrl.ifBlank { "—" })
            RowDivider()
            SettingRow("Owner 权限", if (owner) "已开启" else "未开启")
        }
        Spacer(Modifier.height(8.dp))
        GhostButton("重新连接", onClick = onReconnect, modifier = Modifier.fillMaxWidth())
        Spacer(Modifier.height(8.dp))
        GhostButton("退出登录", onClick = onLogout, danger = true, modifier = Modifier.fillMaxWidth())

        /* AI 人设 */
        Spacer(Modifier.height(20.dp))
        SectionHead("AI 人设", trailing = { GhostButton("编辑", compact = true, onClick = onOpenPersona) })
        val previewShape = RoundedCornerShape(12.dp)
        Column(
            Modifier
                .fillMaxWidth()
                .clip(previewShape)
                .background(JarvisCard)
                .border(1.dp, JarvisLine, previewShape)
                .padding(horizontal = 13.dp, vertical = 10.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("当前人设", fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, color = JarvisText, modifier = Modifier.weight(1f))
                val tone = when (personaStatusStyle) {
                    "cat" -> "猫娘可爱"
                    "plain" -> "简洁中性"
                    "custom" -> "自定义后缀" + if (personaStatusSuffix.isNotBlank()) "「$personaStatusSuffix」" else ""
                    else -> "跟随人设"
                }
                Text("运行状态：$tone", fontSize = 10.5.sp, color = JarvisMuted)
            }
            Spacer(Modifier.height(6.dp))
            val content = personaContent
            if (content == null) {
                Text("加载中…", fontSize = 12.sp, color = JarvisMuted)
            } else {
                Text(
                    content.trim().ifBlank { "还没有设置人设" },
                    fontSize = 12.sp,
                    lineHeight = 19.sp,
                    color = JarvisText,
                    maxLines = 9,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        /* 模型与能力 */
        Spacer(Modifier.height(20.dp))
        ModelSection(client = client, models = models, onChanged = { loadAll() })

        /* 登录设备 */
        Spacer(Modifier.height(12.dp))
        SectionHead("登录设备")
        HintText("设备 ID 由客户端自动生成，仅用于消息路由，不参与身份/权限。")
        if (devices.isEmpty()) {
            EmptyNote("暂无设备", Modifier.padding(vertical = 10.dp))
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(7.dp)) {
                devices.forEach { d ->
                    val shape = RoundedCornerShape(10.dp)
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(shape)
                            .background(JarvisCard)
                            .border(1.dp, JarvisLine, shape)
                            .padding(horizontal = 11.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(d.str("name").ifBlank { "设备" }, fontSize = 12.5.sp, color = JarvisText)
                            val seen = d.str("lastSeen")
                            if (seen.isNotBlank()) {
                                Text("最近：${formatTaskTime(seen)}", fontSize = 10.5.sp, color = JarvisMuted)
                            }
                        }
                        Text(if (d.optBoolean("online")) "在线" else "离线", fontSize = 12.sp, color = JarvisMuted)
                    }
                }
            }
        }

        /* 执行设备 */
        Spacer(Modifier.height(20.dp))
        SectionHead("执行设备", trailing = {
            Text(if (pairedDeviceId.isNotBlank()) "已配对" else "未配对", fontSize = 12.sp, color = JarvisMuted)
        })
        HintText("配对本机为执行设备后，天枢可调用本机的 android.* 工具（定位 / 短信 / 闹钟 / 通知）。")
        SettingsCard {
            SettingRow("设备 ID", pairedDeviceId.ifBlank { "—" })
        }
        Spacer(Modifier.height(8.dp))
        if (pairedDeviceId.isBlank()) {
            GhostButton("配对本机为执行设备", onClick = { startPairing() }, modifier = Modifier.fillMaxWidth())
        } else {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                GhostButton("重新配对", onClick = {
                    prefs.clearDevice()
                    pairedDeviceId = ""
                    startPairing()
                }, modifier = Modifier.weight(1f))
                GhostButton("解除配对", onClick = {
                    runCatching { (context.applicationContext as PolarisApplication).deviceClient.stop() }
                    prefs.clearDevice()
                    pairedDeviceId = ""
                    showToast(context, "已解除配对")
                }, modifier = Modifier.weight(1f))
            }
        }

        /* Jarvis 工具 */
        Spacer(Modifier.height(20.dp))
        SectionHead("Jarvis 工具")
        HintText("查看 Jarvis 当前可用的工具和启停状态。")
        GhostButton("查看 Jarvis 工具", onClick = onOpenTools, modifier = Modifier.fillMaxWidth())

        /* 系统通知 */
        Spacer(Modifier.height(20.dp))
        SectionHead("系统通知", trailing = { Text(if (notifyOn) "已开启" else "已关闭", fontSize = 12.5.sp, color = JarvisMuted) })
        JarvisCheckRow("新消息使用系统通知（后台 / 锁屏）", notifyOn) { notifyOn = it }
        HintText("需要允许系统通知权限。App 后台保活时会有一条低优先级常驻通知；被系统清理后可能收不到，保持后台运行更稳定。")
        SettingsCard {
            SettingRow("电池优化", "—")
            RowDivider()
            SettingRow("精确闹钟（看门狗）", "—")
            RowDivider()
            SettingRow("通知监听（票务 / 邮件 / 支付通知）", if (listenerAccess) "已开启" else "未开启")
            RowDivider()
            SettingRow("短信权限（读取 + 接收）", if (smsGranted) "已授权" else "未授权")
            RowDivider()
            SettingRow("定位权限", if (locGranted) "已授权" else "未授权")
        }
        Spacer(Modifier.height(8.dp))
        val keepaliveButtons: List<Pair<String, () -> Unit>> = listOf(
            "电池不优化" to {
                openSystem(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            },
            "自启动设置" to { showToast(context, "请到系统设置里允许自启动 / 关联启动 / 后台活动") },
            "通知设置" to {
                openSystem(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))
            },
            "精确闹钟" to { showToast(context, "请到系统设置里允许精确闹钟") },
            "通知使用权" to {
                openSystem(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
            },
            "短信权限" to {
                smsPermLauncher.launch(arrayOf(Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS))
            },
            "定位权限" to {
                locPermLauncher.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
            },
            "应用设置" to {
                openSystem(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
            },
        )
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            keepaliveButtons.chunked(2).forEach { rowItems ->
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    rowItems.forEach { (label, action) ->
                        GhostButton(label, onClick = action, modifier = Modifier.weight(1f))
                    }
                }
            }
        }
        HintText("一加/ColorOS：允许自启动、关联启动、后台活动；最近任务里锁定 Jarvis。")
        HintText("开启「通知使用权」后，Polaris 能自动读取 12306 等 App 的出票通知并建行程提醒、邮箱通知触发邮件检查、微信/支付宝/银行 App 支付通知自动记账；授予短信权限后，新到的银行短信会自动记账。")
        GhostButton("发送测试通知", onClick = onSendTestNotification, modifier = Modifier.fillMaxWidth())

        /* 语音回复 */
        Spacer(Modifier.height(20.dp))
        SectionHead("语音回复")
        JarvisCheckRow("Jarvis 回复时附带语音（只念口语段 + 文字详情）", voiceReply) { next ->
            voiceReply = next
            scope.launch {
                client.putJson("/api/v1/settings", JSONObject().put("voiceReply", next))
                    .onFailure { showToast(context, "保存失败：${it.message}") }
            }
        }
        HintText("开启后，Jarvis 会把回复里适合念出来的口语部分（打招呼、简单结论、猫娘语气）合成一条语音消息发回来，详细内容看文字就行。")

        /* 测试模式 */
        Spacer(Modifier.height(20.dp))
        SectionHead("测试模式")
        JarvisCheckRow("当前 App 仅作测试/备用；正式使用请用微信", testMode) { next ->
            testMode = next
            scope.launch {
                client.putJson("/api/v1/settings", JSONObject().put("testMode", next))
                    .onFailure { showToast(context, "保存失败：${it.message}") }
            }
        }

        /* App 更新 */
        Spacer(Modifier.height(20.dp))
        SectionHead("App 更新", trailing = { Text(updateStatus, fontSize = 12.sp, color = JarvisMuted) })
        SettingsCard {
            SettingRow("当前版本", versionName)
        }
        HintText("检查到新版本后在本机下载 APK、校验 sha256，通过后拉起系统安装界面；安装需允许「安装未知应用」。")
        GhostButton("检查更新", onClick = {
            updateStatus = "检查中…"
            updateInfo = null
            scope.launch {
                client.getJson("/api/v1/app/version")
                    .onSuccess {
                        val v = it.str("version")
                        val url = it.str("url")
                        if (v.isBlank() || url.isBlank()) {
                            updateStatus = "服务端还没有发布 App 版本"
                            showToast(context, "服务端还没有发布 App 版本")
                        } else if (versionNewer(v, versionName)) {
                            updateInfo = it
                            updateStatus = "发现新版本 $v"
                        } else {
                            updateStatus = "已是最新（服务端 $v）"
                            showToast(context, "已是最新")
                        }
                    }
                    .onFailure {
                        updateStatus = "检查失败"
                        showToast(context, "检查失败：${it.message}")
                    }
            }
        }, modifier = Modifier.fillMaxWidth())
        val pendingUpdate = updateInfo
        if (pendingUpdate != null) {
            Spacer(Modifier.height(8.dp))
            val sizeText = pendingUpdate.optLong("size", 0)
            val shaText = pendingUpdate.str("sha256")
            HintText("版本 ${pendingUpdate.str("version")} · ${if (sizeText > 0) String.format("%.1f MB", sizeText / 1024.0 / 1024.0) else "大小未知"} · sha256 ${shaText.take(12)}…")
            PrimaryButton(
                text = if (updateBusy) "正在下载校验…" else "下载并安装",
                enabled = !updateBusy,
                onClick = {
                    if (updateBusy) return@PrimaryButton
                    val sha = pendingUpdate.str("sha256")
                    val rawUrl = pendingUpdate.str("url")
                    val fileName = pendingUpdate.str("fileName").ifBlank { "Polaris-Tianquan-${pendingUpdate.str("version")}.apk" }
                    if (sha.isBlank() || rawUrl.isBlank()) {
                        showToast(context, "版本信息缺少校验值或下载地址")
                        return@PrimaryButton
                    }
                    if (!AppUpdater.canInstallPackages(context)) {
                        AppUpdater.openInstallPermissionSettings(context)
                        updateStatus = "请先允许「安装未知应用」，再点一次下载并安装"
                        showToast(context, "请允许「安装未知应用」后重试")
                        return@PrimaryButton
                    }
                    val url = if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) rawUrl else prefs.serverUrl + rawUrl
                    updateBusy = true
                    updateStatus = "正在下载…"
                    scope.launch {
                        val result = withContext(Dispatchers.IO) {
                            runCatching { AppUpdater.download(context, url, sha, fileName) }
                        }
                        updateBusy = false
                        result.onSuccess { apk ->
                            updateStatus = "下载完成 · sha256 校验通过"
                            runCatching { context.startActivity(AppUpdater.installIntent(context, apk)) }
                                .onFailure {
                                    updateStatus = "无法拉起系统安装界面"
                                    showToast(context, "无法拉起系统安装界面")
                                }
                        }.onFailure { err ->
                            updateStatus = "更新失败"
                            showToast(context, "更新失败：${err.message ?: "未知错误"}")
                        }
                    }
                },
                modifier = Modifier.fillMaxWidth(),
            )
        }

        /* 关于 */
        Spacer(Modifier.height(20.dp))
        SectionHead("关于")
        HintText("Polaris App 测试版 · 会话 / 工具 / 用量数据按用户隔离。")
        Spacer(Modifier.height(18.dp))
    }

    if (showConnDialog) {
        JarvisDialog(title = "修改连接设置", onDismiss = { showConnDialog = false }) {
            DialogField("服务器地址", serverInput, { serverInput = it }, placeholder = "http://8.133.190.117")
            HintText("保存后会断开当前连接并重新连接服务器。")
            Spacer(Modifier.height(8.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                GhostButton("取消", onClick = { showConnDialog = false })
                Spacer(Modifier.width(8.dp))
                PrimaryButton("保存", onClick = {
                    val url = serverInput.trim().trimEnd('/')
                    if (url.isBlank()) {
                        showToast(context, "服务器地址不能为空")
                    } else {
                        prefs.serverUrl = url
                        showConnDialog = false
                        onReconnect()
                    }
                })
            }
        }
    }

    if (pairingState.isNotBlank()) {
        JarvisDialog(title = "配对本机为执行设备", onDismiss = { if (pairingState != "pending") pairingState = "" }) {
            if (pairingState == "pending") {
                Text("配对码", fontSize = 12.sp, color = JarvisMuted)
                Spacer(Modifier.height(4.dp))
                Text(
                    pairingCode,
                    fontSize = 30.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = 4.sp,
                    fontFamily = FontFamily.Monospace,
                    color = JarvisGreen,
                    modifier = Modifier.fillMaxWidth(),
                    textAlign = TextAlign.Center,
                )
                Spacer(Modifier.height(8.dp))
                HintText("在天枢控制端输入这个配对码批准：网页控制台 / CLI `node packages/tianquan/cli.mjs pair ${pairingCode}`")
                HintText(pairingMsg)
                Spacer(Modifier.height(8.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    GhostButton("取消", onClick = { pairingState = "" })
                }
            } else {
                Text(pairingMsg.ifBlank { "配对成功" }, fontSize = 14.sp, color = JarvisText)
                Spacer(Modifier.height(8.dp))
                HintText("设备 ID：$pairedDeviceId")
                Spacer(Modifier.height(8.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    PrimaryButton("好的", onClick = { pairingState = "" })
                }
            }
        }
    }
}

@Composable
private fun RowDivider() {
    Box(Modifier.fillMaxWidth().height(1.dp).background(JarvisLine))
}

/** 版本号比较（x.y.z 逐段比较，忽略前缀 v 与非数字后缀） */
private fun versionNewer(candidate: String, current: String): Boolean {
    fun parts(value: String) = value.trim().trimStart('v', 'V')
        .split(Regex("[^0-9]+")).filter { it.isNotEmpty() }.map { it.toIntOrNull() ?: 0 }
    val a = parts(candidate)
    val b = parts(current)
    for (i in 0 until maxOf(a.size, b.size)) {
        val left = a.getOrElse(i) { 0 }
        val right = b.getOrElse(i) { 0 }
        if (left > right) return true
        if (left < right) return false
    }
    return false
}

@Composable
private fun InlineEdit(value: String, onChange: (String) -> Unit, onSave: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        val shape = RoundedCornerShape(8.dp)
        Box(
            Modifier
                .width(124.dp)
                .clip(shape)
                .background(JarvisCard)
                .border(1.dp, JarvisLine, shape)
                .padding(horizontal = 8.dp, vertical = 5.dp),
        ) {
            BasicTextField(
                value = value,
                onValueChange = onChange,
                singleLine = true,
                textStyle = TextStyle(fontSize = 13.sp, color = JarvisText),
                cursorBrush = SolidColor(JarvisGreenSoft),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        Spacer(Modifier.width(6.dp))
        GhostButton("保存", compact = true, onClick = onSave)
    }
}

/* ---------------- 工具页 ---------------- */

@Composable
fun ToolsScreen(client: PolarisClient, onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var tools by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var loaded by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var query by remember { mutableStateOf("") }
    var scopeIdx by remember { mutableStateOf(1) } // 0 我的 1 全部
    var busyId by remember { mutableStateOf("") }
    var expandedId by remember { mutableStateOf("") }
    var detail by remember { mutableStateOf<JSONObject?>(null) }
    var detailLoading by remember { mutableStateOf(false) }
    var cfgValues by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    var saving by remember { mutableStateOf(false) }

    fun load() {
        scope.launch {
            client.getJson("/api/v1/tools")
                .onSuccess {
                    tools = it.optJSONArray("tools")?.objects() ?: emptyList()
                    loaded = true
                    error = ""
                }
                .onFailure {
                    error = it.message ?: "加载失败"
                    loaded = true
                }
        }
    }
    LaunchedEffect(Unit) { load() }

    fun replaceTool(updated: JSONObject?) {
        if (updated == null) return
        val id = updated.str("id")
        tools = tools.map { item -> if (item.str("id") == id) updated else item }
        if (detail?.str("id") == id) detail = updated
    }

    fun toggleTool(t: JSONObject) {
        val id = t.str("id")
        if (!t.optBoolean("available", true)) {
            showToast(context, "该工具待接入，暂不可启用")
            return
        }
        if (busyId.isNotBlank()) return
        val next = !t.optBoolean("enabled", true)
        busyId = id
        scope.launch {
            client.putJson("/api/v1/tools/${Uri.encode(id)}", JSONObject().put("enabled", next))
                .onSuccess { res -> replaceTool(res.optJSONObject("tool")) }
                .onFailure { showToast(context, "操作失败：${it.message ?: "请稍后再试"}") }
            busyId = ""
        }
    }

    fun toggleExpand(id: String) {
        if (expandedId == id) {
            expandedId = ""
            detail = null
            cfgValues = emptyMap()
            return
        }
        expandedId = id
        detail = null
        detailLoading = true
        cfgValues = emptyMap()
        scope.launch {
            client.getJson("/api/v1/tools/${Uri.encode(id)}")
                .onSuccess { res ->
                    if (expandedId != id) return@onSuccess
                    val tool = res.optJSONObject("tool")
                    detail = tool
                    val map = mutableMapOf<String, String>()
                    val cfg = tool?.optJSONObject("config")
                    if (cfg != null) {
                        val keys = cfg.keys()
                        while (keys.hasNext()) {
                            val key = keys.next()
                            map[key] = cfg.optString(key, "")
                        }
                    }
                    cfgValues = map
                    detailLoading = false
                }
                .onFailure {
                    if (expandedId == id) {
                        showToast(context, "加载详情失败：${it.message ?: "请稍后再试"}")
                        expandedId = ""
                        detail = null
                        detailLoading = false
                    }
                }
        }
    }

    fun saveTool(d: JSONObject) {
        if (saving) return
        val id = d.str("id")
        val fields = d.optJSONArray("configFields")?.objects() ?: emptyList()
        val config = JSONObject()
        val secrets = JSONObject()
        fields.forEach { field ->
            val key = field.str("key")
            val value = cfgValues[key] ?: ""
            if (field.optBoolean("secret", false)) {
                if (value.isNotBlank()) secrets.put(key, value)
            } else {
                config.put(key, value)
            }
        }
        val body = JSONObject()
            .put("enabled", d.optBoolean("enabled", true))
            .put("config", config)
            .put("secrets", secrets)
        saving = true
        scope.launch {
            client.putJson("/api/v1/tools/${Uri.encode(id)}", body)
                .onSuccess { res ->
                    replaceTool(res.optJSONObject("tool"))
                    cfgValues = emptyMap()
                    showToast(context, "「${d.str("name").ifBlank { id }}」已保存")
                }
                .onFailure { showToast(context, "保存失败：${it.message ?: "请稍后再试"}") }
            saving = false
        }
    }

    val q = query.trim().lowercase()
    val visible = tools.filter { t ->
        val scopeOk = scopeIdx == 1 || t.str("source") == "user"
        val queryOk = q.isBlank() ||
            t.str("name").lowercase().contains(q) ||
            t.str("summary").lowercase().contains(q) ||
            t.str("description").lowercase().contains(q)
        scopeOk && queryOk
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
            title = "工具",
            onBack = onBack,
            actions = { Text("${visible.size}/${tools.size}", fontSize = 12.5.sp, color = JarvisMuted) },
        )
        Spacer(Modifier.height(10.dp))
        val searchShape = RoundedCornerShape(10.dp)
        Box(
            Modifier
                .fillMaxWidth()
                .clip(searchShape)
                .background(JarvisCard)
                .border(1.dp, JarvisLine, searchShape)
                .padding(horizontal = 12.dp, vertical = 10.dp),
        ) {
            BasicTextField(
                value = query,
                onValueChange = { query = it },
                singleLine = true,
                textStyle = TextStyle(fontSize = 14.sp, color = JarvisText),
                cursorBrush = SolidColor(JarvisGreenSoft),
                modifier = Modifier.fillMaxWidth(),
                decorationBox = { inner ->
                    Box {
                        if (query.isEmpty()) Text("搜索工具、能力、标签…", fontSize = 14.sp, color = Color(0xFF8A938D))
                        inner()
                    }
                },
            )
        }
        Spacer(Modifier.height(10.dp))
        Segmented(listOf("我的", "全部"), selected = scopeIdx, onSelect = { scopeIdx = it })
        Spacer(Modifier.height(12.dp))
        if (!loaded) {
            EmptyNote("正在加载工具…")
        } else if (error.isNotBlank()) {
            HintText("加载失败：$error", error = true)
        } else if (visible.isEmpty()) {
            EmptyNote("没有匹配的工具")
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(9.dp)) {
                visible.forEach { t ->
                    val id = t.str("id")
                    val shape = RoundedCornerShape(12.dp)
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(shape)
                            .background(JarvisCard)
                            .border(1.dp, JarvisLine, shape),
                    ) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clickable { toggleExpand(id) }
                                .padding(12.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            Box(
                                Modifier
                                    .width(34.dp)
                                    .height(34.dp)
                                    .clip(RoundedCornerShape(9.dp))
                                    .background(Color(0xFFF1EEE4)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(t.str("icon").ifBlank { "🧰" }, fontSize = 18.sp)
                            }
                            Spacer(Modifier.width(11.dp))
                            Column(Modifier.weight(1f)) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Text(
                                        t.str("name"),
                                        fontSize = 14.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        color = JarvisText,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    Spacer(Modifier.width(6.dp))
                                    when {
                                        t.str("class") == "external" || t.str("source") == "external" || t.str("source") == "native" ->
                                            SmallBadge("外接", Color(0xFFEFEDE5), Color(0xFF6F7A73))
                                        t.str("source") == "user" -> SmallBadge("用户", Color(0xFFE8EEF6), Color(0xFF365B86))
                                        else -> SmallBadge("系统", Color(0xFFE6EFE9), Color(0xFF2C6B50))
                                    }
                                    if (t.str("access") == "owner") {
                                        Spacer(Modifier.width(4.dp))
                                        SmallBadge("仅主人", Color(0xFFF4E9E1), Color(0xFF9A5A2E))
                                    }
                                    if (!t.optBoolean("available", true)) {
                                        Spacer(Modifier.width(4.dp))
                                        SmallBadge("待接入", Color(0xFFEFEDE5), Color(0xFF8A8F89))
                                    } else if (!t.optBoolean("enabled", true)) {
                                        Spacer(Modifier.width(4.dp))
                                        SmallBadge("已停用", Color(0xFFEFEDE5), Color(0xFF8A8F89))
                                    }
                                }
                                Spacer(Modifier.height(3.dp))
                                Text(
                                    t.str("summary").ifBlank { t.str("description").ifBlank { "（无说明）" } },
                                    fontSize = 12.sp,
                                    lineHeight = 17.sp,
                                    color = JarvisMuted,
                                    maxLines = 3,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Spacer(Modifier.width(10.dp))
                            JarvisToggle(t.optBoolean("enabled", true)) { toggleTool(t) }
                        }
                        if (expandedId == id) {
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 12.dp)
                                    .padding(bottom = 12.dp),
                            ) {
                                val d = detail
                                if (detailLoading || d == null) {
                                    HintText("正在加载详情…")
                                } else {
                                    Text(
                                        d.str("description").ifBlank { d.str("summary").ifBlank { "（无说明）" } },
                                        fontSize = 12.5.sp,
                                        lineHeight = 18.sp,
                                        color = JarvisMuted,
                                    )
                                    Spacer(Modifier.height(8.dp))
                                    val external = d.str("class") == "external" || d.str("source") == "external" || d.str("source") == "native"
                                    val editable = !external && d.optBoolean("configEditable", false)
                                    val fields = d.optJSONArray("configFields")?.objects() ?: emptyList()
                                    if (external) {
                                        HintText("外接工具由主人统一配置；你只能启用或停用。")
                                    } else if (editable && fields.isNotEmpty()) {
                                        val hasSecrets = d.optJSONObject("hasSecrets") ?: JSONObject()
                                        fields.forEach { field ->
                                            val key = field.str("key")
                                            val secret = field.optBoolean("secret", false)
                                            val label = field.str("label").ifBlank { key }
                                            Text(label, fontSize = 12.sp, color = JarvisMuted)
                                            Spacer(Modifier.height(3.dp))
                                            val inputShape = RoundedCornerShape(9.dp)
                                            BasicTextField(
                                                value = cfgValues[key] ?: "",
                                                onValueChange = { cfgValues = cfgValues + (key to it) },
                                                singleLine = true,
                                                visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
                                                textStyle = TextStyle(fontSize = 13.sp, color = JarvisText),
                                                cursorBrush = SolidColor(JarvisGreenSoft),
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .clip(inputShape)
                                                    .background(Color(0xFFF7F5EF))
                                                    .border(1.dp, JarvisLine, inputShape)
                                                    .padding(horizontal = 10.dp, vertical = 9.dp),
                                                decorationBox = { inner ->
                                                    Box {
                                                        if ((cfgValues[key] ?: "").isEmpty()) {
                                                            val placeholder = if (secret) {
                                                                if (hasSecrets.optBoolean(key, false)) "已配置，留空保持不变"
                                                                else field.str("placeholder").ifBlank { "填写密钥" }
                                                            } else {
                                                                field.str("placeholder").ifBlank { "未设置" }
                                                            }
                                                            Text(placeholder, fontSize = 13.sp, color = Color(0xFF8A938D))
                                                        }
                                                        inner()
                                                    }
                                                },
                                            )
                                            Spacer(Modifier.height(8.dp))
                                        }
                                        GhostButton("保存配置", compact = true, onClick = { saveTool(d) })
                                    } else {
                                        HintText("这个工具没有需要配置的字段。")
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        Spacer(Modifier.height(18.dp))
    }
}

/* ---------------- AI 人设编辑弹窗 ---------------- */

@Composable
fun PersonaDialog(client: PolarisClient, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var loaded by remember { mutableStateOf(false) }
    var content by remember { mutableStateOf("") }
    var statusStyle by remember { mutableStateOf("auto") }
    var suffix by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }
    var saving by remember { mutableStateOf(false) }
    val styles = listOf("auto", "cat", "plain", "custom")
    val styleLabels = listOf("跟随人设", "猫娘可爱", "简洁中性", "自定义后缀")

    LaunchedEffect(Unit) {
        client.getJson("/api/v1/persona")
            .onSuccess {
                content = it.optString("persona")
                val st = it.optJSONObject("status")
                statusStyle = st?.optString("style")?.ifBlank { "auto" } ?: "auto"
                suffix = st?.optString("suffix").orEmpty()
            }
            .onFailure { error = it.message ?: "加载失败" }
        loaded = true
    }

    JarvisDialog(title = "AI 人设与运行状态", onDismiss = onDismiss) {
        DialogField(
            label = "语言风格 / 人设 / 特点",
            value = content,
            onChange = { content = it },
            placeholder = "只填写 AI 的语言风格、人设和性格特点。例如：说话温柔简洁，自称猫娘，喜欢撒娇，偶尔用颜文字…",
            singleLine = false,
            minLines = 9,
        )
        HintText("这里只写语言风格、人设和特点；工具、权限、系统规则、记忆等其他内容不要写。保存后从下一轮对话开始生效。")
        Text("运行状态语气", fontSize = 12.sp, color = JarvisMuted)
        Spacer(Modifier.height(5.dp))
        Segmented(
            options = styleLabels,
            selected = styles.indexOf(statusStyle).coerceAtLeast(0),
            onSelect = { statusStyle = styles[it] },
        )
        Spacer(Modifier.height(10.dp))
        if (statusStyle == "custom") {
            DialogField("状态后缀（最多 16 字）", suffix, { suffix = it.take(16) }, placeholder = "例如：哒、呀、~")
        }
        HintText("“思考中”“整理回复中”等运行状态会按这里的语气显示。")
        if (error.isNotBlank()) {
            Text(error, color = JarvisDanger, fontSize = 12.sp)
            Spacer(Modifier.height(6.dp))
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            GhostButton("用默认人设", compact = true, onClick = { content = "" })
            Spacer(Modifier.weight(1f))
            PrimaryButton(if (saving) "保存中…" else "保存", enabled = !saving && loaded, onClick = {
                saving = true
                error = ""
                scope.launch {
                    val body = JSONObject()
                        .put("persona", content)
                        .put("statusStyle", statusStyle)
                        .put("statusSuffix", suffix)
                    client.putJson("/api/v1/persona", body)
                        .onSuccess { saving = false; onDismiss() }
                        .onFailure { saving = false; error = "保存失败：${it.message}" }
                }
            })
        }
    }
}

/** 短信读取 + 接收权限是否都授予（读取给 android_sms 工具用；接收给短信到达 device_event 用） */
private fun hasSmsPermissions(context: android.content.Context): Boolean {
    val read = ContextCompat.checkSelfPermission(context, Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED
    val receive = ContextCompat.checkSelfPermission(context, Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED
    return read && receive
}
