package dev.polaris.tianquan.ui

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.widget.MediaController
import android.widget.VideoView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AddCircleOutline
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.Keyboard
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import dev.polaris.tianquan.data.ChatMessage
import dev.polaris.tianquan.data.MessageAttachment
import dev.polaris.tianquan.net.PolarisClient
import java.io.File
import java.net.URLEncoder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/* ---------------- 心情与颜色（与 /app/ 前端一致） ---------------- */

private fun moodEmoji(m: Double): String = when {
    m >= 1.75 -> "😻"
    m >= 1.1 -> "😊"
    m >= 0.4 -> "🙂"
    m > -0.4 -> "😐"
    m > -1.1 -> "😒"
    m > -1.75 -> "😤"
    else -> "😠"
}

private fun moodLabel(m: Double): String = when {
    m >= 1.75 -> "超级开心"
    m >= 1.1 -> "开心"
    m >= 0.4 -> "平静愉快"
    m > -0.4 -> "平静"
    m > -1.1 -> "有点闷"
    m > -1.75 -> "不爽"
    else -> "生气"
}

private fun moodColor(m: Double): Color {
    val t = ((m.coerceIn(-2.0, 2.0)) + 2.0) / 4.0
    return Color.hsl((t * 120.0).toFloat(), 0.52f, 0.42f)
}

@Composable
fun ChatScreen(
    client: PolarisClient,
    messages: List<ChatMessage>,
    connected: Boolean,
    assistantName: String,
    owner: Boolean,
    mood: Double,
    moodSpecial: String,
    running: RunState?,
    subagentActive: Set<String>,
    approval: JSONObject?,
    hasMore: Boolean,
    loadingOlder: Boolean,
    onLoadOlder: suspend () -> Unit,
    onSend: (String, List<MessageAttachment>) -> Unit,
    onInterrupt: () -> Unit,
    onRefresh: suspend () -> Unit,
    contextInfo: JSONObject?,
    onRefreshContext: () -> Unit,
    onSessionSwitched: () -> Unit,
    onOpenPersona: () -> Unit,
    onApprovalDecision: (Boolean) -> Unit,
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val focusManager = LocalFocusManager.current
    val scope = rememberCoroutineScope()
    var input by remember { mutableStateOf("") }
    var voiceMode by remember { mutableStateOf(false) }
    var showAttachSheet by remember { mutableStateOf(false) }
    var inputFocused by remember { mutableStateOf(false) }
    var pendingAttachments by remember { mutableStateOf<List<MessageAttachment>>(emptyList()) }
    var uploading by remember { mutableStateOf(false) }
    var viewerAttachment by remember { mutableStateOf<MessageAttachment?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    var shelfItems by remember { mutableStateOf(loadShelf(context)) }
    var shelfCollapsed by remember { mutableStateOf(false) }
    val listState = rememberLazyListState()

    fun shelfAdd(att: MessageAttachment) {
        val item = shelfFileFrom(att)
        val next = shelfItems.filter { it.key != item.key } + item
        shelfItems = next
        saveShelf(context, next)
        shelfCollapsed = false
        showToast(context, "已最小化到文件架")
    }

    fun shelfRemove(item: ShelfFile) {
        val next = shelfItems.filter { it.key != item.key }
        shelfItems = next
        saveShelf(context, next)
    }

    fun submit() {
        val text = input.trim()
        if (text.isNotEmpty() || pendingAttachments.isNotEmpty()) {
            onSend(text, pendingAttachments)
            input = ""
            pendingAttachments = emptyList()
        }
    }

    // 选中的图片/文件 → 上传到天枢 → 进入待发送附件列表
    fun uploadPicked(uri: Uri?) {
        if (uri == null) return
        if (pendingAttachments.size >= 3) {
            showToast(context, "最多添加 3 个附件")
            return
        }
        val resolver = context.contentResolver
        val name = displayNameOf(context, uri)
        val mime = resolver.getType(uri) ?: "application/octet-stream"
        scope.launch {
            uploading = true
            try {
                val bytes = withContext(Dispatchers.IO) {
                    runCatching { resolver.openInputStream(uri)?.use { it.readBytes() } }.getOrNull()
                }
                if (bytes == null || bytes.isEmpty()) {
                    showToast(context, "读取文件失败")
                    return@launch
                }
                client.uploadAttachment(name, mime, bytes).onSuccess { json ->
                    val id = json.optString("id")
                    val att = MessageAttachment(
                        id = id,
                        mediaId = id,
                        fileName = json.optString("fileName").ifBlank { name },
                        mime = json.optString("mime").ifBlank { mime },
                        size = json.optLong("size", bytes.size.toLong()),
                        kind = kindOfMime(mime),
                    )
                    pendingAttachments = pendingAttachments + att
                }.onFailure { showToast(context, "上传失败：${it.message ?: "未知错误"}") }
            } finally {
                uploading = false
            }
        }
    }

    var showImagePicker by remember { mutableStateOf(false) }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> uploadPicked(uri) }

    // 按住说话：录音 → 上传 → 作为音频附件直接发出（与 Jarvis App 一致）
    var recording by remember { mutableStateOf(false) }
    var recorder by remember { mutableStateOf<VoiceRecorder?>(null) }
    val micPermissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        showToast(context, if (granted) "已授予麦克风权限，再按住说话" else "需要麦克风权限才能录音")
    }
    fun startVoice(): Boolean {
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            return false
        }
        val rec = VoiceRecorder(context)
        if (!rec.start()) {
            showToast(context, "录音启动失败")
            return false
        }
        recorder = rec
        recording = true
        return true
    }
    fun finishVoice(released: Boolean) {
        val rec = recorder ?: return
        recorder = null
        recording = false
        if (!released) {
            rec.cancel()
            return
        }
        val f = rec.stop() ?: return
        val bytes = runCatching { f.readBytes() }.getOrNull()
        runCatching { f.delete() }
        if (bytes == null || bytes.isEmpty()) {
            showToast(context, "录音失败")
            return
        }
        scope.launch {
            uploading = true
            try {
                client.uploadAttachment("语音_${System.currentTimeMillis()}.m4a", "audio/mp4", bytes).onSuccess { json ->
                    val id = json.optString("id")
                    val att = MessageAttachment(
                        id = id,
                        mediaId = id,
                        fileName = json.optString("fileName").ifBlank { "语音" },
                        mime = json.optString("mime").ifBlank { "audio/mp4" },
                        size = json.optLong("size", bytes.size.toLong()),
                        kind = "audio",
                    )
                    onSend("", listOf(att))
                }.onFailure { showToast(context, "语音上传失败：${it.message ?: "未知错误"}") }
            } finally {
                uploading = false
            }
        }
    }

    // 只有末尾消息变化才滚到底；往前插入更早消息时不动位置
    var scrolledOnce by remember { mutableStateOf(false) }
    val lastMessage = messages.lastOrNull()
    LaunchedEffect(lastMessage?.id, lastMessage?.text?.length) {
        if (lastMessage != null) {
            // 列表第 0 项是「加载更早」提示条，最后一条消息的下标 = messages.size
            runCatching { listState.animateScrollToItem(messages.size) }
            scrolledOnce = true
        }
    }
    val atTop by remember {
        derivedStateOf { listState.firstVisibleItemIndex <= 0 && listState.firstVisibleItemScrollOffset <= 2 }
    }
    val hasMoreNow by rememberUpdatedState(hasMore)
    val loadingOlderNow by rememberUpdatedState(loadingOlder)
    val onLoadOlderNow by rememberUpdatedState(onLoadOlder)
    // 滚到顶自动加载更早一页（120 条）；加载完把视口锚回原来的第一条消息，
    // 避免停在顶部被反复触发、把整段历史一次全拉出来
    LaunchedEffect(scrolledOnce) {
        if (!scrolledOnce) return@LaunchedEffect
        snapshotFlow { atTop && hasMoreNow && !loadingOlderNow }
            .collect { shouldLoad ->
                if (!shouldLoad) return@collect
                val anchorId = messages.firstOrNull()?.id
                onLoadOlderNow()
                if (anchorId != null) {
                    val anchorIndex = messages.indexOfFirst { it.id == anchorId }
                    if (anchorIndex > 0) runCatching { listState.scrollToItem(anchorIndex + 1) }
                }
            }
    }

    Column(
        Modifier
            .fillMaxSize()
            // 输入法弹起时 imePadding 会在底部留出等高的 padding；底色用画布色，避免出现一大块绿框
            .background(JarvisCanvas)
            .imePadding(),
    ) {
        ChatTopBar(
            client = client,
            connected = connected,
            assistantName = assistantName,
            owner = owner,
            mood = mood,
            moodSpecial = moodSpecial,
            contextInfo = contextInfo,
            onRefreshContext = onRefreshContext,
            onSessionSwitched = onSessionSwitched,
            onOpenPersona = onOpenPersona,
        )
        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .background(JarvisCanvas),
        ) {
            Box(Modifier.fillMaxWidth().weight(1f)) {
                if (messages.isEmpty()) {
                    Text(
                        "和 $assistantName 说点什么喵～",
                        color = JarvisMuted,
                        fontSize = 13.sp,
                        modifier = Modifier.align(Alignment.Center),
                    )
                } else {
                    LazyColumn(
                        state = listState,
                        modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        contentPadding = PaddingValues(vertical = 12.dp),
                    ) {
                        item(key = "older-hint") {
                            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                                Text(
                                    when {
                                        loadingOlder -> "正在加载更早的消息…"
                                        hasMore -> "上滑加载更早消息"
                                        else -> "没有更多消息了"
                                    },
                                    fontSize = 11.5.sp,
                                    color = JarvisMuted.copy(alpha = if (loadingOlder || hasMore) 0.9f else 0.55f),
                                    modifier = Modifier.padding(vertical = 2.dp),
                                )
                            }
                        }
                        items(messages, key = { it.id }) { message ->
                            MessageBubble(
                                message,
                                client = client,
                                onCopy = {
                                    clipboard.setText(AnnotatedString(message.text))
                                    showToast(context, "已复制")
                                },
                                onOpenImage = { viewerAttachment = it },
                                onAddToShelf = { shelfAdd(it) },
                            )
                        }
                    }
                }

                // 右侧文件架：最小化到这里的文件（常驻入口，可折叠）
                ShelfRail(
                    items = shelfItems,
                    collapsed = shelfCollapsed,
                    onToggleCollapse = { shelfCollapsed = !shelfCollapsed },
                    onOpen = { item ->
                        val att = MessageAttachment(
                            id = item.mediaId.ifBlank { item.key },
                            mediaId = item.mediaId,
                            fileName = item.fileName,
                            mime = item.mime,
                            size = item.size,
                            kind = item.kind,
                        )
                        if (item.kind == "image") viewerAttachment = att
                        else showToast(context, "「${item.fileName}」暂不支持预览")
                    },
                    onRemove = { shelfRemove(it) },
                    modifier = Modifier.align(Alignment.TopEnd),
                )

                // 右下角浮动按钮列：刷新 + 回到最下端
                val atBottom by remember { derivedStateOf { !listState.canScrollForward } }
                val refreshTransition = rememberInfiniteTransition(label = "refresh-spin")
                val refreshAngle by refreshTransition.animateFloat(
                    initialValue = 0f,
                    targetValue = 360f,
                    animationSpec = infiniteRepeatable(tween(900, easing = LinearEasing)),
                    label = "refresh-angle",
                )
                Column(
                    Modifier
                        .align(Alignment.BottomEnd)
                        .padding(end = 10.dp, bottom = 10.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    CircleFab(
                        icon = Icons.Outlined.Refresh,
                        contentDescription = "刷新会话",
                        angle = if (refreshing) refreshAngle else 0f,
                        onClick = {
                            if (!refreshing) {
                                refreshing = true
                                scope.launch {
                                    try { onRefresh() } finally { refreshing = false }
                                }
                            }
                        },
                    )
                    CircleFab(
                        icon = Icons.Outlined.ArrowDownward,
                        contentDescription = "回到最下方",
                        dimmed = atBottom,
                        onClick = { scope.launch { listState.animateScrollToItem(messages.size) } },
                    )
                }
            }
            if (running != null) {
                RunStatusBar(running, onInterrupt)
            }
            if (subagentActive.isNotEmpty()) {
                SubagentStatusBar(subagentActive.size)
            }
            if (pendingAttachments.isNotEmpty() || uploading) {
                PendingAttachmentBar(
                    items = pendingAttachments,
                    uploading = uploading,
                    onRemove = { att -> pendingAttachments = pendingAttachments.filter { it.id != att.id } },
                )
            }
            ComposerBar(
                input = input,
                onInputChange = { input = it },
                focused = inputFocused,
                onFocusChange = { inputFocused = it },
                voiceMode = voiceMode,
                onToggleVoice = { voiceMode = !voiceMode },
                hasAttachments = pendingAttachments.isNotEmpty() || uploading,
                onSend = { submit() },
                onOpenAttach = { showAttachSheet = true },
                recording = recording,
                onVoiceStart = { startVoice() },
                onVoiceEnd = { released -> finishVoice(released) },
                assistantName = assistantName,
            )
        }
    }

    if (showAttachSheet) {
        AttachSheet(
            onDismiss = { showAttachSheet = false },
            onPick = { label ->
                showAttachSheet = false
                when (label) {
                    "图片" -> {
                        focusManager.clearFocus() // 收起键盘，选图页占满可用区域
                        showImagePicker = true
                    }
                    "文件" -> filePicker.launch(arrayOf("*/*"))
                    else -> showToast(context, "$label 暂未接入")
                }
            },
        )
    }

    if (showImagePicker) {
        // 单条消息最多 3 个附件，选择器里按剩余名额勾选
        val remain = (3 - pendingAttachments.size).coerceAtLeast(1)
        ImagePickerScreen(
            maxCount = remain,
            onDismiss = { showImagePicker = false },
            onPicked = { uris ->
                showImagePicker = false
                uris.forEach { uploadPicked(it) }
            },
        )
    }

    if (approval != null) {
        ApprovalDialog(approval = approval, onDecision = onApprovalDecision)
    }

    viewerAttachment?.let { att ->
        ImageViewerDialog(
            client = client,
            att = att,
            onDismiss = { viewerAttachment = null },
            onMinimize = {
                shelfAdd(att)
                viewerAttachment = null
            },
        )
    }
}

/* ---------------- 顶栏 ---------------- */

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ChatTopBar(
    client: PolarisClient,
    connected: Boolean,
    assistantName: String,
    owner: Boolean,
    mood: Double,
    moodSpecial: String,
    contextInfo: JSONObject?,
    onRefreshContext: () -> Unit,
    onSessionSwitched: () -> Unit,
    onOpenPersona: () -> Unit,
) {
    var showContextDialog by remember { mutableStateOf(false) }
    var showSessionsDialog by remember { mutableStateOf(false) }
    val contextData = remember(contextInfo) { buildContextBar(contextInfo) }
    Column(
        Modifier
            .fillMaxWidth()
            .background(JarvisGreen)
            .statusBarsPadding()
            .padding(start = 14.dp, end = 14.dp, top = 2.dp, bottom = 6.dp),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Row(
                Modifier
                    .weight(1f)
                    .combinedClickable(onClick = {}, onLongClick = { showSessionsDialog = true }),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val dotColor = when {
                    connected -> Color(0xFF5FBF8F)
                    else -> Color(0xFFD9A441)
                }
                Box(
                    Modifier
                        .size(9.dp)
                        .clip(CircleShape)
                        .background(dotColor),
                )
                Spacer(Modifier.width(5.dp))
                Text(
                    assistantName.ifBlank { "Jarvis" },
                    color = JarvisCream,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    letterSpacing = 0.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.width(6.dp))
                MoodBadge(mood = mood, special = moodSpecial)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                val pillShape = RoundedCornerShape(999.dp)
                Box(
                    Modifier
                        .clip(pillShape)
                        .background(Color.White.copy(alpha = 0.10f))
                        .border(1.dp, Color(0x57F2EFE4), pillShape)
                        .clickable(onClick = onOpenPersona)
                        .padding(horizontal = 7.dp, vertical = 2.dp),
                ) {
                    Text("⚙ AI 人设", color = JarvisCream, fontSize = 9.sp)
                }
                if (owner) {
                    Box(
                        Modifier
                            .clip(pillShape)
                            .background(Color(0xFFCFE6D8))
                            .padding(horizontal = 7.dp, vertical = 2.dp),
                    ) {
                        Text("Owner", color = JarvisGreen, fontSize = 9.5.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
        Spacer(Modifier.height(4.dp))
        // 上下文彩条（点开看明细 / 压缩上下文）
        Box(
            Modifier
                .fillMaxWidth()
                .height(5.dp)
                .clip(RoundedCornerShape(999.dp))
                .background(Color(0x29F2EFE4))
                .clickable { showContextDialog = true },
        ) {
            if (contextData == null) {
                // 空状态：只有轨道和下面的 75% 阈值线
            } else {
                val denom = if (contextData.maxTokens > 0) contextData.maxTokens.toFloat() else maxOf(contextData.totalTokens, 1).toFloat()
                val used = contextData.visible.sumOf { it.tokens }
                val freeWeight = if (contextData.maxTokens > 0) maxOf(denom - used, 0f) else 0f
                Row(Modifier.fillMaxSize()) {
                    contextData.visible.forEach { item ->
                        // 各段和空闲都用同一单位（token 数）作权重；空闲权重如果没换算成同一单位，
                        // 会把彩色段挤成 0 宽，整条就只剩轨道背景（空白）
                        Box(
                            Modifier
                                .weight(maxOf(item.tokens, 1).toFloat())
                                .fillMaxHeight()
                                .background(item.color),
                        )
                    }
                    if (freeWeight > 0f) Spacer(Modifier.weight(freeWeight))
                }
            }
            // 75% 压缩阈值线（对齐 /app/ 前端 .context-threshold，有数据/空状态都显示）
            Row(Modifier.fillMaxSize()) {
                Spacer(Modifier.weight(3f))
                Box(Modifier.width(1.dp).fillMaxHeight().background(Color(0x8CF2EFE4)))
                Spacer(Modifier.weight(1f))
            }
        }
        Spacer(Modifier.height(3.dp))
        Row(
            Modifier.fillMaxWidth().clickable { showContextDialog = true },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (contextData != null) {
                contextData.legend.forEach { item ->
                    val a = if (item.tokens > 0) 1f else 0.45f
                    Box(Modifier.size(5.dp).clip(CircleShape).background(item.color.copy(alpha = a)))
                    Spacer(Modifier.width(3.dp))
                    Text(item.label, color = Color(0xFFD8E3DD).copy(alpha = a), fontSize = 9.sp, maxLines = 1)
                    Spacer(Modifier.width(6.dp))
                }
            }
            Spacer(Modifier.weight(1f))
            Text(
                when {
                    contextData == null -> "—"
                    contextData.maxTokens > 0 -> "${formatTokens(contextData.maxTokens)} · ${contextData.percentage}%${if (contextData.pendingCompact) " · 压缩后" else ""}"
                    else -> "${formatTokens(contextData.totalTokens)} tokens"
                },
                color = Color(0xFFD8E3DD),
                fontSize = 9.5.sp,
            )
        }
    }

    if (showContextDialog) {
        ContextDialog(
            client = client,
            data = contextData,
            onDismiss = { showContextDialog = false },
            onRefreshContext = onRefreshContext,
        )
    }

    if (showSessionsDialog) {
        SessionsDialog(
            client = client,
            onDismiss = { showSessionsDialog = false },
            onSwitched = {
                showSessionsDialog = false
                onSessionSwitched()
            },
        )
    }
}

/* ---------------- 多会话 ---------------- */

@Composable
private fun SessionsDialog(
    client: PolarisClient,
    onDismiss: () -> Unit,
    onSwitched: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var sessions by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var current by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(true) }
    var busy by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        client.getJson("/api/v1/sessions")
            .onSuccess {
                sessions = it.optJSONArray("sessions")?.objects() ?: emptyList()
                current = it.str("current")
            }
            .onFailure { showToast(context, "加载会话失败：${it.message}") }
        loading = false
    }

    JarvisDialog(title = "会话", onDismiss = { if (!busy) onDismiss() }) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            HintText("点一个会话切换；新会话从空历史开始")
            Spacer(Modifier.weight(1f))
            PrimaryButton(
                text = "＋ 新会话",
                enabled = !busy,
                onClick = {
                    if (busy) return@PrimaryButton
                    busy = true
                    scope.launch {
                        client.postJson("/api/v1/sessions", JSONObject())
                            .onSuccess {
                                busy = false
                                onSwitched()
                            }
                            .onFailure {
                                busy = false
                                showToast(context, "新建会话失败：${it.message ?: "未知错误"}")
                            }
                    }
                },
            )
        }
        Spacer(Modifier.height(8.dp))
        if (loading) {
            EmptyNote("加载中…")
        } else if (sessions.isEmpty()) {
            EmptyNote("还没有会话")
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(7.dp)) {
                sessions.forEach { item ->
                    val id = item.str("sessionId")
                    val isCurrent = id == current
                    val shape = RoundedCornerShape(10.dp)
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(shape)
                            .background(if (isCurrent) Color(0xFFEAF3EE) else JarvisCard)
                            .border(1.dp, if (isCurrent) JarvisGreenSoft else JarvisLine, shape)
                            .clickable(enabled = !busy) {
                                if (busy) return@clickable
                                if (isCurrent) {
                                    onDismiss()
                                    return@clickable
                                }
                                busy = true
                                scope.launch {
                                    client.postJson("/api/v1/sessions/${URLEncoder.encode(id, "UTF-8")}/switch")
                                        .onSuccess {
                                            busy = false
                                            onSwitched()
                                        }
                                        .onFailure {
                                            busy = false
                                            showToast(context, "切换失败：${it.message ?: "未知错误"}")
                                        }
                                }
                            }
                            .padding(horizontal = 11.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                item.str("name").ifBlank { "会话" },
                                fontSize = 12.5.sp,
                                color = JarvisText,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val preview = item.str("preview")
                            if (preview.isNotBlank()) {
                                Text(preview, fontSize = 10.5.sp, color = JarvisMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            val last = item.str("lastActiveAt")
                            if (last.isNotBlank()) {
                                Text("最近：${formatTaskTime(last)}", fontSize = 10.5.sp, color = JarvisMuted)
                            }
                        }
                        if (isCurrent) {
                            Text("当前", fontSize = 11.sp, color = JarvisGreen, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            }
        }
    }
}

/* ---------------- 上下文彩条 / 压缩上下文 ---------------- */

private data class ContextBarItem(val label: String, val color: Color, val tokens: Int)

private data class ContextBarData(
    val visible: List<ContextBarItem>,
    val legend: List<ContextBarItem>,
    val rows: List<ContextBarItem>,
    val maxTokens: Int,
    val totalTokens: Int,
    val percentage: Int,
    val pendingCompact: Boolean,
)

private data class ContextGroupSpec(val id: String, val label: String, val color: Color, val ids: List<String>)

private val CONTEXT_GROUP_SPECS = listOf(
    ContextGroupSpec("system", "系统", Color(0xFF3987E5), listOf("system_prompt")),
    ContextGroupSpec("messages", "历史", Color(0xFFD95926), listOf("messages")),
    ContextGroupSpec("tools", "工具", Color(0xFF199E70), listOf("system_tools", "mcp_tools", "mcp_instructions", "custom_agents")),
    ContextGroupSpec("memory", "长期记忆", Color(0xFF9085E9), listOf("memory_files", "skills")),
    ContextGroupSpec("buffer", "预留", Color(0xFFC98500), listOf("autocompact_buffer", "compact_buffer")),
    ContextGroupSpec("other", "其他", Color(0xFFD55181), emptyList()),
)

private fun buildContextBar(context: JSONObject?): ContextBarData? {
    if (context == null) return null
    val categories = context.optJSONArray("categories") ?: return null
    if (categories.length() == 0) return null
    val sums = CONTEXT_GROUP_SPECS.associate { it.id to 0 }.toMutableMap()
    for (i in 0 until categories.length()) {
        val c = categories.optJSONObject(i) ?: continue
        val kind = c.str("kind")
        if (kind == "deferred") continue
        val id = c.str("id")
        val tokens = c.optInt("tokens", 0)
        if (id == "free_space" || kind == "free") continue
        val spec = CONTEXT_GROUP_SPECS.firstOrNull { id in it.ids } ?: CONTEXT_GROUP_SPECS.last()
        sums[spec.id] = (sums[spec.id] ?: 0) + tokens
    }
    val totalTokens = context.optInt("totalTokens", 0)
    val summed = sums.values.sum()
    if (totalTokens > summed) sums["other"] = (sums["other"] ?: 0) + (totalTokens - summed)
    val visible = CONTEXT_GROUP_SPECS.mapNotNull { spec ->
        val tokens = sums[spec.id] ?: 0
        if (tokens > 0) ContextBarItem(spec.label, spec.color, tokens) else null
    }
    if (visible.isEmpty()) return null
    // 图例固定显示五类：系统 / 历史 / 工具 / 长期记忆 / 预留（0 也显示，和记忆系统对应）
    val legend = CONTEXT_GROUP_SPECS.filter { it.id != "other" }.map { spec ->
        ContextBarItem(spec.label, spec.color, sums[spec.id] ?: 0)
    }
    val maxTokens = context.optInt("maxTokens", 0).let { if (it > 0) it else context.optInt("rawMaxTokens", 0) }
    val used = maxOf(totalTokens, summed)
    val free = if (maxTokens > 0) maxOf(0, maxTokens - used) else 0
    val rows = legend.toMutableList()
    if (free > 0) rows.add(ContextBarItem("空闲", Color(0xFFB8C2BC), free))
    // percentage 是小数（如 20.93），与 /app/ 前端一致四舍五入成 21%，不要直接截断成 20
    val percentage = context.optDouble("percentage", 0.0).let {
        if (it > 0) Math.round(it).toInt() else if (maxTokens > 0) Math.round(totalTokens * 100.0 / maxTokens).toInt() else 0
    }
    return ContextBarData(
        visible = visible,
        legend = legend,
        rows = rows,
        maxTokens = maxTokens,
        totalTokens = totalTokens,
        percentage = percentage,
        pendingCompact = context.optBoolean("pendingCompact", false),
    )
}

@Composable
private fun ContextDialog(
    client: PolarisClient,
    data: ContextBarData?,
    onDismiss: () -> Unit,
    onRefreshContext: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var running by remember { mutableStateOf(false) }
    JarvisDialog(title = "上下文明细", onDismiss = { if (!running) onDismiss() }) {
        if (data == null) {
            HintText("等待下一次回复后显示上下文明细")
        } else {
            data.rows.forEach { item ->
                Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(8.dp).clip(CircleShape).background(item.color))
                    Spacer(Modifier.width(6.dp))
                    Text(item.label, fontSize = 12.5.sp, color = JarvisText, modifier = Modifier.weight(1f))
                    Text(formatTokens(item.tokens), fontSize = 12.5.sp, color = JarvisText)
                }
            }
            if (data.pendingCompact) {
                Spacer(Modifier.height(4.dp))
                HintText("已压缩：以上为压缩后的预估占用，下一轮回复后更新为精确统计")
            }
        }
        Spacer(Modifier.height(8.dp))
        HintText("压缩后下一轮对话生效，不会删除聊天记录")
        Spacer(Modifier.height(6.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
            GhostButton("关闭", onClick = { if (!running) onDismiss() })
            Spacer(Modifier.width(8.dp))
            PrimaryButton(
                text = if (running) "正在压缩上下文…" else "压缩上下文",
                enabled = !running,
                onClick = {
                    if (running) return@PrimaryButton
                    running = true
                    scope.launch {
                        val compactedSeqBefore = client.getJson("/api/v1/session/current")
                            .getOrNull()
                            ?.optJSONObject("session")
                            ?.optLong("compactedSeq", 0L)
                        client.postJson("/api/v1/session/compact", JSONObject())
                            .onSuccess { res ->
                                running = false
                                if (res.optBoolean("partial")) showToast(context, "旧消息比较多，已经压了一部分，再点一次继续喵")
                                else showToast(context, "压缩完成，上下文条已按压缩后整理")
                                onRefreshContext()
                            }
                            .onFailure { err ->
                                val compactedSeqAfter = client.getJson("/api/v1/session/current")
                                    .getOrNull()
                                    ?.optJSONObject("session")
                                    ?.optLong("compactedSeq", 0L)
                                running = false
                                if (compactedSeqBefore != null && compactedSeqAfter != null && compactedSeqAfter > compactedSeqBefore) {
                                    showToast(context, "压缩完成，上下文条已按压缩后整理")
                                } else {
                                    showToast(context, "压缩失败：${err.message ?: "未知错误"}")
                                }
                                onRefreshContext()
                            }
                    }
                },
            )
        }
    }
}

@Composable
private fun MoodBadge(mood: Double, special: String) {
    val m = mood.coerceIn(-2.0, 2.0)
    val sp = special.trim()
    val label = sp.ifBlank { moodLabel(m) }
    val emoji = if (sp.isNotBlank()) "😤" else moodEmoji(m)
    val degree = (if (m >= 0) "+" else "") + String.format("%.1f", m)
    val color = moodColor(m)
    val pct = (((m + 2) / 4).coerceIn(0.0, 1.0)).toFloat()
    val shape = RoundedCornerShape(9.dp)
    Column(
        Modifier
            .widthIn(min = 76.dp)
            .clip(shape)
            .background(Color.White.copy(alpha = 0.05f))
            .border(1.dp, color, shape)
            .padding(start = 7.dp, end = 7.dp, top = 2.dp, bottom = 3.dp),
    ) {
        Row(verticalAlignment = Alignment.Bottom) {
            Text(emoji, fontSize = 11.sp)
            Spacer(Modifier.width(3.dp))
            Text(label, color = Color(0xFFE8F0EB), fontSize = 10.sp, lineHeight = 13.sp)
            Spacer(Modifier.width(3.dp))
            Text(degree, color = Color(0xFFE8F0EB).copy(alpha = 0.72f), fontSize = 9.5.sp, lineHeight = 13.sp)
        }
        Spacer(Modifier.height(2.dp))
        Canvas(Modifier.width(52.dp).height(7.dp)) {
            val trackH = 3.dp.toPx()
            val top = (size.height - trackH) / 2f
            drawRoundRect(
                brush = Brush.horizontalGradient(
                    listOf(Color(0xFFC0504D), Color(0xFFE0A800), Color(0xFF3F9D6B)),
                ),
                topLeft = Offset(0f, top),
                size = Size(size.width, trackH),
                cornerRadius = CornerRadius(trackH / 2f),
            )
            val cx = size.width * pct
            val cy = size.height / 2f
            val r = 3.dp.toPx()
            drawCircle(Color.White, radius = r, center = Offset(cx.coerceIn(r, size.width - r), cy))
            drawCircle(color, radius = r, center = Offset(cx.coerceIn(r, size.width - r), cy), style = Stroke(width = 1.4.dp.toPx()))
        }
    }
}

/* ---------------- 消息气泡 ---------------- */

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun MessageBubble(
    message: ChatMessage,
    client: PolarisClient,
    onCopy: () -> Unit,
    onOpenImage: (MessageAttachment) -> Unit,
    onAddToShelf: (MessageAttachment) -> Unit,
) {
    val isUser = message.role == "user"
    val isSmall = message.role == "tool" || message.role == "system"

    if (isSmall) {
        Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
            Text(
                text = message.text.ifBlank { "…" },
                color = JarvisMuted,
                fontSize = 12.sp,
                lineHeight = 17.sp,
                modifier = Modifier
                    .combinedClickable(onClick = {}, onLongClick = onCopy)
                    .background(Color(0xFFEFECE1), RoundedCornerShape(999.dp))
                    .padding(horizontal = 10.dp, vertical = 5.dp),
            )
        }
        return
    }

    val shape = if (isUser) {
        RoundedCornerShape(topStart = 12.dp, topEnd = 12.dp, bottomStart = 12.dp, bottomEnd = 4.dp)
    } else {
        RoundedCornerShape(topStart = 12.dp, topEnd = 12.dp, bottomStart = 4.dp, bottomEnd = 12.dp)
    }

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
    ) {
        val bubbleModifier = if (isUser) {
            Modifier.background(JarvisGreenSoft, shape)
        } else {
            Modifier.background(JarvisCard, shape).border(1.dp, JarvisLine, shape)
        }
        Column(
            modifier = bubbleModifier
                .widthIn(max = 264.dp)
                .combinedClickable(onClick = {}, onLongClick = onCopy)
                .padding(horizontal = 11.dp, vertical = 8.dp),
        ) {
            if (!isUser && message.tag == "cron") {
                val tagShape = RoundedCornerShape(999.dp)
                Box(
                    Modifier
                        .padding(bottom = 5.dp)
                        .clip(tagShape)
                        .border(1.dp, Color(0x24123B2F), tagShape)
                        .padding(horizontal = 7.dp, vertical = 1.dp),
                ) {
                    Text(
                        if (message.cronSummary.isBlank()) "⏰ 定时任务" else "⏰ 定时任务 · ${message.cronSummary}",
                        fontSize = 10.5.sp,
                        color = JarvisGreenSoft,
                    )
                }
            }
            val textColor = if (isUser) JarvisUserText else JarvisText
            if (message.attachments.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    message.attachments.forEach { att ->
                        when (att.kind) {
                            "image" -> MediaThumb(
                                client = client,
                                mediaId = att.mediaId,
                                modifier = Modifier
                                    .width(150.dp)
                                    .height(150.dp)
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable { onOpenImage(att) },
                            )
                            "audio" -> AudioBubble(client = client, att = att, isUser = isUser, textColor = textColor)
                            "video" -> VideoBubble(client = client, att = att, isUser = isUser, textColor = textColor)
                            else -> Row(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(if (isUser) Color(0x1F123B2F) else JarvisCanvas)
                                    .clickable { onAddToShelf(att) }
                                    .padding(horizontal = 8.dp, vertical = 5.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text("📄", fontSize = 12.sp)
                                Spacer(Modifier.width(5.dp))
                                Text(
                                    att.fileName,
                                    fontSize = 12.sp,
                                    color = textColor,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.widthIn(max = 190.dp),
                                )
                            }
                        }
                    }
                }
                if (message.text.isNotBlank()) Spacer(Modifier.height(6.dp))
            }
            if (isUser) {
                if (message.text.isNotBlank()) {
                    Text(
                        text = message.text,
                        color = textColor,
                        fontSize = 14.sp,
                        lineHeight = 21.sp,
                    )
                }
            } else if (message.text.isNotBlank()) {
                MarkdownText(
                    text = message.text,
                    color = textColor,
                    fontSize = 14.sp,
                    lineHeight = 21.sp,
                )
            }
        }
    }
}

/* ---------------- 运行状态条 ---------------- */

@Composable
private fun SubagentStatusBar(count: Int) {
    val transition = rememberInfiniteTransition(label = "subagent-dot")
    val dotAlpha by transition.animateFloat(
        initialValue = 0.25f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(900), RepeatMode.Reverse),
        label = "subagent-dot-alpha",
    )
    Column(Modifier.fillMaxWidth().background(JarvisCanvas)) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(JarvisLine))
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier
                    .size(8.dp)
                    .alpha(dotAlpha)
                    .clip(CircleShape)
                    .background(JarvisGreenSoft),
            )
            Spacer(Modifier.width(7.dp))
            Text(
                "子代理运行中 ×$count（后台异步，可继续对话）",
                fontSize = 11.5.sp,
                color = JarvisMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun RunStatusBar(running: RunState, onInterrupt: () -> Unit) {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(running.state, running.since) {
        while (true) {
            now = System.currentTimeMillis()
            delay(500)
        }
    }
    val transition = rememberInfiniteTransition(label = "run-dot")
    val dotAlpha by transition.animateFloat(
        initialValue = 0.25f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(900), RepeatMode.Reverse),
        label = "run-dot-alpha",
    )
    val text = when (running.state) {
        "thinking" -> "思考中喵…"
        "writing" -> "整理回复中…"
        "tool" -> "调用 ${running.tool.ifBlank { "工具" }}…"
        else -> ""
    }
    val elapsed = ((now - running.since).coerceAtLeast(0) / 1000)
    Column(Modifier.fillMaxWidth().background(JarvisCanvas)) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(JarvisLine))
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier
                    .size(8.dp)
                    .alpha(dotAlpha)
                    .clip(CircleShape)
                    .background(JarvisGreenSoft),
            )
            Spacer(Modifier.width(7.dp))
            Text(text, fontSize = 11.5.sp, color = JarvisMuted, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text("${elapsed}s", fontSize = 11.5.sp, color = JarvisMuted.copy(alpha = 0.75f))
            Spacer(Modifier.width(8.dp))
            val shape = RoundedCornerShape(999.dp)
            Box(
                Modifier
                    .clip(shape)
                    .background(Color(0x14A33A2B))
                    .border(1.dp, Color(0x73A33A2B), shape)
                    .clickable(onClick = onInterrupt)
                    .padding(horizontal = 10.dp, vertical = 2.dp),
            ) {
                Text("打断", color = JarvisDanger, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

/* ---------------- 输入栏 ---------------- */

@Composable
private fun ComposerBar(
    input: String,
    onInputChange: (String) -> Unit,
    focused: Boolean,
    onFocusChange: (Boolean) -> Unit,
    voiceMode: Boolean,
    onToggleVoice: () -> Unit,
    hasAttachments: Boolean,
    onSend: () -> Unit,
    onOpenAttach: () -> Unit,
    recording: Boolean,
    onVoiceStart: () -> Boolean,
    onVoiceEnd: (Boolean) -> Unit,
    assistantName: String,
) {
    Column(Modifier.fillMaxWidth().background(JarvisCanvas)) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(JarvisLine))
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 7.dp),
            verticalAlignment = Alignment.Bottom,
        ) {
            Box(
                Modifier
                    .size(34.dp, 38.dp)
                    .clickable(onClick = onToggleVoice),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    if (voiceMode) Icons.Outlined.Keyboard else Icons.Outlined.Mic,
                    contentDescription = if (voiceMode) "切换到键盘" else "语音输入",
                    tint = JarvisText,
                    modifier = Modifier.size(24.dp),
                )
            }
            if (!voiceMode) {
                val inputShape = RoundedCornerShape(10.dp)
                BasicTextField(
                    value = input,
                    onValueChange = onInputChange,
                    textStyle = TextStyle(fontSize = 15.sp, color = JarvisText, lineHeight = 21.sp),
                    cursorBrush = SolidColor(JarvisGreenSoft),
                    maxLines = 5,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { onSend() }),
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 38.dp, max = 104.dp)
                        .clip(inputShape)
                        .background(JarvisCard)
                        .border(1.dp, if (focused) JarvisGreenSoft else JarvisLine, inputShape)
                        .onFocusChanged { onFocusChange(it.isFocused) }
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    decorationBox = { inner ->
                        Box {
                            if (input.isEmpty()) {
                                Text(
                                    if (assistantName.isBlank()) "说点什么喵～" else "和 $assistantName 说点什么喵～",
                                    color = Color(0xFFA8B0AA),
                                    fontSize = 15.sp,
                                )
                            }
                            inner()
                        }
                    },
                )
                Spacer(Modifier.width(4.dp))
                if (input.isNotBlank() || hasAttachments) {
                    val shape = RoundedCornerShape(10.dp)
                    Box(
                        Modifier
                            .height(38.dp)
                            .clip(shape)
                            .background(JarvisGreen)
                            .clickable(onClick = onSend)
                            .padding(horizontal = 13.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text("发送", color = JarvisCream, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                    }
                } else {
                    Box(
                        Modifier.size(34.dp, 38.dp).clickable(onClick = onOpenAttach),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            Icons.Outlined.AddCircleOutline,
                            contentDescription = "附件",
                            tint = JarvisMuted,
                            modifier = Modifier.size(27.dp),
                        )
                    }
                }
            } else {
                val shape = RoundedCornerShape(10.dp)
                Box(
                    Modifier
                        .weight(1f)
                        .height(38.dp)
                        .clip(shape)
                        .background(if (recording) Color(0x1FA33A2B) else JarvisCard)
                        .border(1.dp, if (recording) JarvisDanger else JarvisLine, shape)
                        .pointerInput(Unit) {
                            detectTapGestures(onPress = {
                                if (onVoiceStart()) {
                                    val released = tryAwaitRelease()
                                    onVoiceEnd(released)
                                }
                            })
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        if (recording) "松开 发送" else "按住 说话",
                        color = if (recording) JarvisDanger else JarvisText,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
                Spacer(Modifier.width(4.dp))
                Box(
                    Modifier.size(34.dp, 38.dp).clickable(onClick = onOpenAttach),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        Icons.Outlined.AddCircleOutline,
                        contentDescription = "附件",
                        tint = JarvisMuted,
                        modifier = Modifier.size(27.dp),
                    )
                }
            }
        }
    }
}

/* ---------------- 附件面板（UI 先拉起来，选择后提示暂未接入） ---------------- */

@Composable
private fun AttachSheet(onDismiss: () -> Unit, onPick: (String) -> Unit) {
    // 页内浮层（不用 Dialog 窗口）：全屏 Dialog 窗口会被系统下移一个状态栏高度，底部按钮会掉出屏幕
    Box(Modifier.fillMaxSize().imePadding()) {
        Box(
            Modifier
                .fillMaxSize()
                .background(Color(0x59123B2F))
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = onDismiss,
                ),
        )
        Column(
            Modifier
                .fillMaxWidth()
                .align(Alignment.BottomCenter)
                .clip(RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp))
                .background(JarvisCanvas)
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                ) { }
                .padding(start = 14.dp, end = 14.dp, top = 20.dp, bottom = 16.dp),
        ) {
                val items = listOf(
                    "🖼️" to "图片",
                    "📷" to "拍照",
                    "🎬" to "视频",
                    "🎥" to "拍视频",
                    "🎤" to "语音",
                    "📄" to "文件",
                )
                Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
                    items.chunked(4).forEach { rowItems ->
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            rowItems.forEach { (emoji, label) ->
                                Column(
                                    Modifier
                                        .weight(1f)
                                        .clickable { onPick(label) },
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                ) {
                                    Box(
                                        Modifier
                                            .size(58.dp)
                                            .clip(RoundedCornerShape(14.dp))
                                            .background(JarvisCard)
                                            .border(1.dp, JarvisLine, RoundedCornerShape(14.dp)),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Text(emoji, fontSize = 27.sp)
                                    }
                                    Spacer(Modifier.height(8.dp))
                                    Text(label, fontSize = 12.sp, color = JarvisMuted)
                                }
                            }
                            repeat(4 - rowItems.size) { Spacer(Modifier.weight(1f)) }
                        }
                    }
                }
                Spacer(Modifier.height(14.dp))
                val cancelShape = RoundedCornerShape(10.dp)
                Box(
                    Modifier
                        .fillMaxWidth()
                        .clip(cancelShape)
                        .background(JarvisCard)
                        .border(1.dp, JarvisLine, cancelShape)
                        .clickable(onClick = onDismiss)
                        .padding(vertical = 11.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text("取消", color = JarvisText, fontSize = 14.sp)
                }
            }
        }
}

/* ---------------- 管理员授权弹窗 ---------------- */

@Composable
private fun ApprovalDialog(approval: JSONObject, onDecision: (Boolean) -> Unit) {
    val summary = approval.optString("summary").ifBlank { "（未提供说明）" }
    val command = approval.optString("command")
    JarvisDialog(title = "🔐 管理员授权请求", onDismiss = {}, dismissible = false) {
        Text(summary, fontSize = 14.sp, lineHeight = 22.sp, color = JarvisText)
        Spacer(Modifier.height(10.dp))
        val shape = RoundedCornerShape(10.dp)
        Box(
            Modifier
                .fillMaxWidth()
                .clip(shape)
                .background(JarvisCanvas)
                .border(1.dp, JarvisLine, shape)
                .padding(horizontal = 12.dp, vertical = 10.dp),
        ) {
            Text(command, fontSize = 12.sp, lineHeight = 18.sp, color = JarvisText, fontFamily = FontFamily.Monospace)
        }
        Spacer(Modifier.height(6.dp))
        HintText("点「允许」将以管理员权限在你的电脑上执行这条命令；长时间未处理会自动取消。")
        Spacer(Modifier.height(8.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
            GhostButton("拒绝", onClick = { onDecision(false) })
            Spacer(Modifier.width(8.dp))
            PrimaryButton("允许", onClick = { onDecision(true) })
        }
    }
}

/* ---------------- 附件：上传 / 预览 / 图片查看 ---------------- */

private fun kindOfMime(mime: String): String {
    val m = mime.lowercase()
    return when {
        m.startsWith("image/") -> "image"
        m.startsWith("video/") -> "video"
        m.startsWith("audio/") -> "audio"
        else -> "file"
    }
}

private fun displayNameOf(context: Context, uri: Uri): String {
    runCatching {
        context.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                val idx = c.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) {
                    val name = c.getString(idx)
                    if (!name.isNullOrBlank()) return name
                }
            }
        }
    }
    return uri.lastPathSegment?.substringAfterLast('/')?.ifBlank { null } ?: "附件"
}

/** 音频附件（语音回复 / 语音输入）：点按播放/暂停（下载到缓存后用 MediaPlayer 播放） */
@Composable
private fun AudioBubble(client: PolarisClient, att: MessageAttachment, isUser: Boolean, textColor: Color) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var player by remember { mutableStateOf<MediaPlayer?>(null) }
    var playing by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var durationSec by remember { mutableStateOf(0) }
    DisposableEffect(Unit) {
        onDispose { runCatching { player?.release() } }
    }

    fun toggle() {
        val current = player
        if (current != null) {
            runCatching {
                if (current.isPlaying) current.pause() else current.start()
                playing = current.isPlaying
            }.onFailure { playing = false }
            return
        }
        if (loading) return
        loading = true
        scope.launch {
            val bytes = withContext(Dispatchers.IO) { client.fetchMedia(att.mediaId).getOrNull() }
            if (bytes == null || bytes.isEmpty()) {
                loading = false
                showToast(context, "语音加载失败")
                return@launch
            }
            val ext = if (att.mime.contains("mpeg") || att.fileName.endsWith(".mp3", ignoreCase = true)) "mp3" else "wav"
            val prepared = withContext(Dispatchers.IO) {
                runCatching {
                    val file = File(context.cacheDir, "voice_${att.mediaId}.$ext")
                    file.writeBytes(bytes)
                    val mp = MediaPlayer()
                    try {
                        mp.setDataSource(file.absolutePath)
                        mp.prepare()
                        mp
                    } catch (e: Exception) {
                        runCatching { mp.release() }
                        throw e
                    }
                }.getOrNull()
            }
            loading = false
            if (prepared == null) {
                showToast(context, "语音播放失败")
                return@launch
            }
            durationSec = (prepared.duration / 1000).coerceAtLeast(1)
            prepared.setOnCompletionListener {
                playing = false
                runCatching { prepared.seekTo(0) }
            }
            player = prepared
            runCatching {
                prepared.start()
                playing = true
            }.onFailure {
                playing = false
                showToast(context, "语音播放失败")
            }
        }
    }

    val shape = RoundedCornerShape(10.dp)
    Row(
        modifier = Modifier
            .clip(shape)
            .background(if (isUser) Color(0x1F123B2F) else JarvisCanvas)
            .clickable { toggle() }
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(if (playing) "⏸" else "▶", fontSize = 12.sp, color = textColor)
        Spacer(Modifier.width(6.dp))
        Text(
            when {
                loading -> "语音加载中…"
                playing -> "正在播放 ${durationSec}″"
                durationSec > 0 -> "语音 ${durationSec}″"
                else -> "语音"
            },
            fontSize = 12.sp,
            color = textColor,
        )
    }
}

/** 视频附件（AI 生成的视频）：点按下载到缓存后在弹窗里播放 */
@Composable
private fun VideoBubble(client: PolarisClient, att: MessageAttachment, isUser: Boolean, textColor: Color) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var loading by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var playPath by remember { mutableStateOf<String?>(null) }

    fun open() {
        if (loading) return
        loading = true
        failed = false
        scope.launch {
            val bytes = withContext(Dispatchers.IO) { client.fetchMedia(att.mediaId).getOrNull() }
            if (bytes == null || bytes.isEmpty()) {
                loading = false
                failed = true
                showToast(context, "视频加载失败")
                return@launch
            }
            val path = withContext(Dispatchers.IO) {
                runCatching {
                    val dir = File(context.cacheDir, "video").apply { mkdirs() }
                    val f = File(dir, "video_${att.mediaId}.mp4")
                    f.writeBytes(bytes)
                    f.absolutePath
                }.getOrNull()
            }
            loading = false
            if (path == null) {
                failed = true
                showToast(context, "视频保存失败")
                return@launch
            }
            playPath = path
        }
    }

    val shape = RoundedCornerShape(10.dp)
    Column(
        modifier = Modifier
            .clip(shape)
            .background(if (isUser) Color(0x1F123B2F) else JarvisCanvas)
            .clickable { open() }
            .padding(horizontal = 10.dp, vertical = 6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(if (loading) "⏳" else "🎬", fontSize = 12.sp, color = textColor)
            Spacer(Modifier.width(6.dp))
            Text(
                when {
                    loading -> "视频加载中…"
                    failed -> "视频加载失败 · 点按重试"
                    else -> "视频 · 点击播放"
                },
                fontSize = 12.sp,
                color = textColor,
            )
        }
        if (att.fileName.isNotBlank()) {
            Spacer(Modifier.height(2.dp))
            Text(
                att.fileName,
                fontSize = 10.5.sp,
                color = JarvisMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 190.dp),
            )
        }
    }
    playPath?.let { path ->
        VideoPlayerDialog(path = path) { playPath = null }
    }
}

@Composable
private fun VideoPlayerDialog(path: String, onDismiss: () -> Unit) {
    var videoView by remember { mutableStateOf<VideoView?>(null) }
    DisposableEffect(Unit) {
        onDispose {
            runCatching { videoView?.stopPlayback() }
        }
    }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Box(
            Modifier
                .fillMaxSize()
                .background(Color(0xE6000000)),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                Modifier.fillMaxWidth().padding(8.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                AndroidView(
                    factory = { ctx ->
                        VideoView(ctx).apply {
                            val controller = MediaController(ctx)
                            controller.setAnchorView(this)
                            setMediaController(controller)
                            setVideoPath(path)
                            start()
                            videoView = this
                        }
                    },
                    modifier = Modifier.fillMaxWidth().aspectRatio(16f / 9f),
                )
                Spacer(Modifier.height(10.dp))
                Text(
                    "关闭",
                    color = Color.White,
                    fontSize = 14.sp,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(Color(0x33FFFFFF))
                        .clickable { onDismiss() }
                        .padding(horizontal = 22.dp, vertical = 8.dp),
                )
            }
        }
    }
}

@Composable
private fun MediaThumb(client: PolarisClient, mediaId: String, modifier: Modifier = Modifier) {
    var bitmap by remember(mediaId) { mutableStateOf<ImageBitmap?>(null) }
    var failed by remember(mediaId) { mutableStateOf(false) }
    LaunchedEffect(mediaId) {
        client.fetchMedia(mediaId).onSuccess { bytes ->
            val decoded = runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size) }.getOrNull()
            if (decoded != null) bitmap = decoded.asImageBitmap() else failed = true
        }.onFailure { failed = true }
    }
    Box(modifier.background(Color(0x14000000), RoundedCornerShape(8.dp)), contentAlignment = Alignment.Center) {
        val bmp = bitmap
        if (bmp != null) {
            Image(bitmap = bmp, contentDescription = "图片", contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
        } else {
            Text(if (failed) "🖼️" else "加载中…", fontSize = 11.sp, color = JarvisMuted)
        }
    }
}

@Composable
private fun ImageViewerDialog(client: PolarisClient, att: MessageAttachment, onDismiss: () -> Unit, onMinimize: (() -> Unit)? = null) {
    var bitmap by remember(att.mediaId) { mutableStateOf<ImageBitmap?>(null) }
    var failed by remember(att.mediaId) { mutableStateOf(false) }
    LaunchedEffect(att.mediaId) {
        client.fetchMedia(att.mediaId).onSuccess { bytes ->
            val decoded = runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size) }.getOrNull()
            if (decoded != null) bitmap = decoded.asImageBitmap() else failed = true
        }.onFailure { failed = true }
    }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Box(
            Modifier
                .fillMaxSize()
                .background(Color(0xE6000000))
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = onDismiss,
                ),
            contentAlignment = Alignment.Center,
        ) {
            val bmp = bitmap
            when {
                bmp != null -> Image(
                    bitmap = bmp,
                    contentDescription = att.fileName,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier.fillMaxWidth().padding(8.dp),
                )
                failed -> Text("图片加载失败", color = Color.White, fontSize = 14.sp)
                else -> Text("加载中…", color = Color.White, fontSize = 14.sp)
            }
            if (onMinimize != null) {
                val pill = RoundedCornerShape(999.dp)
                Box(
                    Modifier
                        .align(Alignment.TopEnd)
                        .statusBarsPadding()
                        .padding(top = 14.dp, end = 14.dp)
                        .clip(pill)
                        .background(Color(0xCC1C5140))
                        .clickable { onMinimize() }
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                ) {
                    Text("最小化到文件架", color = Color.White, fontSize = 12.sp)
                }
            }
        }
    }
}

/* ---------------- 文件架（最小化文件列表） ---------------- */

private data class ShelfFile(
    val key: String,
    val mediaId: String,
    val fileName: String,
    val mime: String,
    val kind: String,
    val size: Long,
)

private fun shelfFileFrom(att: MessageAttachment) = ShelfFile(
    key = att.mediaId.ifBlank { att.id },
    mediaId = att.mediaId,
    fileName = att.fileName,
    mime = att.mime,
    kind = att.kind,
    size = att.size,
)

private fun loadShelf(context: Context): List<ShelfFile> {
    val raw = context.getSharedPreferences("jarvis_shelf", Context.MODE_PRIVATE).getString("items", "[]") ?: "[]"
    return runCatching {
        val arr = org.json.JSONArray(raw)
        (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            ShelfFile(
                key = o.optString("key"),
                mediaId = o.optString("mediaId"),
                fileName = o.optString("fileName"),
                mime = o.optString("mime"),
                kind = o.optString("kind", "file"),
                size = o.optLong("size", 0),
            )
        }.filter { it.key.isNotBlank() }
    }.getOrDefault(emptyList())
}

private fun saveShelf(context: Context, items: List<ShelfFile>) {
    val arr = org.json.JSONArray()
    items.forEach { item ->
        arr.put(JSONObject().apply {
            put("key", item.key)
            put("mediaId", item.mediaId)
            put("fileName", item.fileName)
            put("mime", item.mime)
            put("kind", item.kind)
            put("size", item.size)
        })
    }
    context.getSharedPreferences("jarvis_shelf", Context.MODE_PRIVATE).edit().putString("items", arr.toString()).apply()
}

private fun shelfTypeLabel(name: String): String {
    val ext = name.substringAfterLast('.', "").lowercase()
    return when (ext) {
        "pdf" -> "PDF"
        "doc", "docx" -> "DOC"
        "xls", "xlsx", "csv" -> "XLS"
        "ppt", "pptx" -> "PPT"
        "zip", "rar", "7z" -> "ZIP"
        "txt", "md" -> "TXT"
        "png", "jpg", "jpeg", "gif", "webp" -> "图"
        "mp4", "mov" -> "视频"
        "mp3", "wav", "m4a" -> "音频"
        else -> ext.take(4).uppercase().ifBlank { "文件" }
    }
}

@Composable
private fun ShelfRail(
    items: List<ShelfFile>,
    collapsed: Boolean,
    onToggleCollapse: () -> Unit,
    onOpen: (ShelfFile) -> Unit,
    onRemove: (ShelfFile) -> Unit,
    modifier: Modifier = Modifier,
) {
    val headShape = RoundedCornerShape(8.dp)
    Column(
        modifier.padding(top = 8.dp, end = 10.dp).width(72.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .clip(headShape)
                .background(Color.White.copy(alpha = 0.92f))
                .border(1.dp, JarvisLine, headShape)
                .clickable(onClick = onToggleCollapse)
                .padding(horizontal = 5.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("文件架", fontSize = 9.5.sp, lineHeight = 14.sp, color = JarvisMuted, maxLines = 1, modifier = Modifier.weight(1f))
            Box(
                Modifier.clip(RoundedCornerShape(999.dp)).background(Color(0x1A123B2F)).padding(horizontal = 4.dp),
            ) {
                Text(if (items.size > 99) "99+" else items.size.toString(), fontSize = 9.sp, lineHeight = 13.sp, color = JarvisGreen)
            }
            Spacer(Modifier.width(3.dp))
            Text(if (collapsed || items.isEmpty()) "▸" else "▾", fontSize = 9.sp, color = JarvisMuted)
        }
        if (!collapsed && items.isNotEmpty()) {
            Column(
                Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                items.forEach { item ->
                    ShelfCard(item, onClick = { onOpen(item) }, onRemove = { onRemove(item) })
                }
            }
        }
    }
}

@Composable
private fun ShelfCard(item: ShelfFile, onClick: () -> Unit, onRemove: () -> Unit) {
    val shape = RoundedCornerShape(9.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(Color.White.copy(alpha = 0.95f))
            .border(1.dp, JarvisLine, shape)
            .clickable(onClick = onClick)
            .padding(horizontal = 6.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier.clip(RoundedCornerShape(5.dp)).background(Color(0x14123B2F)).padding(horizontal = 3.dp, vertical = 1.dp),
            ) {
                Text(shelfTypeLabel(item.fileName), fontSize = 8.sp, fontWeight = FontWeight.Bold, color = JarvisGreen)
            }
            Spacer(Modifier.weight(1f))
            Text(
                "×",
                fontSize = 11.sp,
                color = JarvisMuted,
                modifier = Modifier.clip(RoundedCornerShape(4.dp)).clickable { onRemove() }.padding(horizontal = 2.dp),
            )
        }
        Text(
            item.fileName,
            fontSize = 9.5.sp,
            lineHeight = 13.sp,
            color = JarvisText,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun CircleFab(
    icon: ImageVector,
    contentDescription: String,
    onClick: () -> Unit,
    angle: Float = 0f,
    dimmed: Boolean = false,
) {
    Box(
        Modifier
            .size(36.dp)
            .shadow(4.dp, CircleShape)
            .clip(CircleShape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, CircleShape)
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            icon,
            contentDescription = contentDescription,
            tint = JarvisGreen,
            modifier = Modifier
                .size(18.dp)
                .graphicsLayer {
                    rotationZ = angle
                    alpha = if (dimmed) 0.45f else 1f
                },
        )
    }
}

@Composable
private fun PendingAttachmentBar(items: List<MessageAttachment>, uploading: Boolean, onRemove: (MessageAttachment) -> Unit) {
    Column(Modifier.fillMaxWidth().background(JarvisCanvas)) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(JarvisLine))
        Row(
            Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 10.dp, vertical = 5.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            items.forEach { att ->
                Row(
                    Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .background(JarvisCard)
                        .border(1.dp, JarvisLine, RoundedCornerShape(8.dp))
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(if (att.kind == "image") "🖼️" else "📄", fontSize = 12.sp)
                    Spacer(Modifier.width(4.dp))
                    Text(
                        att.fileName,
                        fontSize = 12.sp,
                        color = JarvisText,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.widthIn(max = 120.dp),
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        "✕",
                        fontSize = 12.sp,
                        color = JarvisMuted,
                        modifier = Modifier.clickable { onRemove(att) },
                    )
                }
            }
            if (uploading) Text("上传中…", fontSize = 12.sp, color = JarvisMuted)
        }
    }
}

/* ---------------- 录音器（按住说话） ---------------- */

private class VoiceRecorder(private val context: Context) {
    private var recorder: MediaRecorder? = null
    private var file: File? = null
    private var startedAt = 0L

    fun start(): Boolean {
        return try {
            val f = File(context.cacheDir, "voice_${System.currentTimeMillis()}.m4a")
            val r = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) MediaRecorder(context) else @Suppress("DEPRECATION") MediaRecorder()
            r.setAudioSource(MediaRecorder.AudioSource.MIC)
            r.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            r.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            r.setAudioEncodingBitRate(64000)
            r.setAudioSamplingRate(16000)
            r.setOutputFile(f.absolutePath)
            r.prepare()
            r.start()
            recorder = r
            file = f
            startedAt = System.currentTimeMillis()
            true
        } catch (e: Exception) {
            release()
            false
        }
    }

    /** 停止并返回录音文件；不足 500ms 视为误触，返回 null */
    fun stop(): File? {
        val r = recorder ?: return null
        recorder = null
        try {
            r.stop()
        } catch (e: Exception) {
            release()
            return null
        }
        try { r.release() } catch (_: Exception) {}
        val f = file
        file = null
        if (f == null || !f.exists() || System.currentTimeMillis() - startedAt < 500) {
            runCatching { f?.delete() }
            return null
        }
        return f
    }

    fun cancel() {
        try { recorder?.stop() } catch (_: Exception) {}
        release()
    }

    private fun release() {
        try { recorder?.release() } catch (_: Exception) {}
        recorder = null
        runCatching { file?.delete() }
        file = null
    }
}
