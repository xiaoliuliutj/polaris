package dev.polaris.tianquan.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.polaris.tianquan.net.PolarisClient
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.net.URLEncoder

/* ---------------- 设置页 · 模型与能力（对齐 Jarvis App） ---------------- */

private val MODEL_CAPABILITIES = listOf(
    "chat" to "对话 LLM",
    "image" to "图片生成",
    "video" to "视频生成",
    "voice" to "语音",
    "embedding" to "Embedding",
)

private val MODEL_PROVIDERS = listOf(
    "anthropic" to "Anthropic 兼容",
    "openai" to "OpenAI 兼容",
    "custom" to "自定义",
)

private fun capabilityLabel(capability: String): String =
    MODEL_CAPABILITIES.firstOrNull { it.first == capability }?.second ?: capability

private fun providerLabel(provider: String): String =
    MODEL_PROVIDERS.firstOrNull { it.first == provider }?.second ?: provider.ifBlank { "custom" }

@Composable
fun ModelSection(client: PolarisClient, models: List<JSONObject>, onChanged: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var creating by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf<JSONObject?>(null) }
    var deleting by remember { mutableStateOf<JSONObject?>(null) }

    SectionHead("模型与能力", trailing = {
        GhostButton("添加模型", compact = true, onClick = { creating = true })
    })
    HintText("LLM 配置整段 JSON 加密保存；普通用户需要配置自己的配置才能聊天；Owner/主会话可回退全局模型。")
    if (models.isEmpty()) {
        EmptyNote("还没有用户模型配置；普通用户需要先配置自己的模型 API。点右上角添加。", Modifier.padding(vertical = 12.dp))
    } else {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            models.forEach { model ->
                ModelCard(model, onEdit = { editing = model }, onDelete = { deleting = model })
            }
        }
    }

    if (creating || editing != null) {
        ModelModal(
            client = client,
            editing = editing,
            onDismiss = { creating = false; editing = null },
            onSaved = {
                creating = false
                editing = null
                onChanged()
            },
        )
    }

    val target = deleting
    if (target != null) {
        JarvisDialog(title = "删除模型", onDismiss = { deleting = null }) {
            val label = target.str("name").ifBlank { target.str("model").ifBlank { "未命名模型" } }
            Text("删除模型「$label」？", fontSize = 13.sp, color = JarvisText, lineHeight = 20.sp)
            Spacer(Modifier.height(14.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                GhostButton("取消", onClick = { deleting = null })
                Spacer(Modifier.width(8.dp))
                PrimaryButton("删除", onClick = {
                    deleting = null
                    scope.launch {
                        client.deleteJson("/api/v1/settings/models/${URLEncoder.encode(target.str("id"), "UTF-8")}")
                            .onSuccess { onChanged() }
                            .onFailure { showToast(context, "删除失败：${it.message}") }
                    }
                })
            }
        }
    }
}

@Composable
private fun ModelCard(model: JSONObject, onEdit: () -> Unit, onDelete: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, shape)
            .padding(horizontal = 12.dp, vertical = 10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                val raw = model.optBoolean("raw", false)
                Text(
                    model.str("name").ifBlank { model.str("model").ifBlank { "未命名模型" } },
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = JarvisText,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val sub = if (raw) {
                    "原始 LLM 配置 · 已加密保存"
                } else {
                    "${capabilityLabel(model.str("capability"))} · ${providerLabel(model.str("provider"))} · ${model.str("model").ifBlank { "—" }}"
                }
                Text(sub, fontSize = 11.sp, lineHeight = 16.sp, color = JarvisMuted, maxLines = 2, overflow = TextOverflow.Ellipsis)
                val hasKey = model.optBoolean("hasKey", false)
                Text(
                    if (raw) "配置已保存" else if (hasKey) "API Key 已配置" else "API Key 未配置",
                    fontSize = 11.sp,
                    lineHeight = 16.sp,
                    color = if (hasKey) JarvisGreen else JarvisDanger,
                )
                val contextWindow = model.optInt("contextWindow", 0)
                if (contextWindow > 0) {
                    Text("上下文窗口：${formatTokens(contextWindow)} tokens", fontSize = 11.sp, lineHeight = 16.sp, color = JarvisMuted)
                }
            }
            Spacer(Modifier.width(6.dp))
            GhostButton("编辑", compact = true, onClick = onEdit)
            Spacer(Modifier.width(6.dp))
            GhostButton("删除", compact = true, danger = true, onClick = onDelete)
        }
    }
}

@Composable
private fun ModelModal(
    client: PolarisClient,
    editing: JSONObject?,
    onDismiss: () -> Unit,
    onSaved: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val rawEditing = editing?.optBoolean("raw", false) ?: false
    var capability by remember { mutableStateOf(editing?.str("capability")?.ifBlank { "chat" } ?: "chat") }
    var name by remember { mutableStateOf(editing?.str("name").orEmpty()) }
    var provider by remember { mutableStateOf(editing?.str("provider")?.ifBlank { "anthropic" } ?: "anthropic") }
    var baseUrl by remember { mutableStateOf(editing?.str("baseUrl").orEmpty()) }
    var modelId by remember { mutableStateOf(editing?.str("model").orEmpty()) }
    var apiKey by remember { mutableStateOf("") }
    val initialWindow = editing?.optInt("contextWindow", 0) ?: 0
    var contextWindow by remember { mutableStateOf(if (initialWindow > 0) initialWindow.toString() else "") }
    var configText by remember { mutableStateOf("") }
    var enabled by remember { mutableStateOf(editing?.optBoolean("enabled", true) ?: true) }
    var testResult by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }
    var saving by remember { mutableStateOf(false) }

    fun save() {
        if (saving) return
        error = ""
        val body = JSONObject()
        try {
            if (capability == "chat") {
                val windowText = contextWindow.trim()
                val window = if (windowText.isEmpty()) 0 else windowText.toIntOrNull() ?: 0
                if (windowText.isNotEmpty() && (window < 100000 || window > 1000000)) {
                    error = "上下文窗口需在 100000–1000000 tokens 之间"
                    return
                }
                val text = configText.trim()
                if (text.isEmpty()) {
                    if (!rawEditing) {
                        error = "请粘贴整段 LLM 配置 JSON"
                        return
                    }
                    // 编辑已有原始配置：留空只更新元数据，保留原配置
                    body.put("capability", "chat")
                        .put("name", editing?.str("name") ?: "LLM 配置")
                        .put("enabled", enabled)
                        .put("contextWindow", window)
                } else {
                    val parsed = try {
                        JSONObject(text)
                    } catch (e: Exception) {
                        error = "JSON 格式错误，请检查逗号和引号"
                        return
                    }
                    val parsedName = parsed.optString("name").ifBlank { parsed.optString("model") }
                        .ifBlank { editing?.str("name").orEmpty().ifBlank { "LLM 配置" } }
                    body.put("capability", "chat")
                        .put("rawConfig", parsed)
                        .put("name", parsedName)
                        .put("enabled", enabled)
                        .put("contextWindow", window)
                }
            } else {
                body.put("capability", capability)
                    .put("name", name.trim())
                    .put("provider", provider)
                    .put("baseUrl", baseUrl.trim())
                    .put("model", modelId.trim())
                    .put("enabled", enabled)
                if (apiKey.isNotBlank()) body.put("apiKey", apiKey)
            }
        } catch (e: Exception) {
            error = "请检查填写内容"
            return
        }
        saving = true
        scope.launch {
            val result = if (editing != null) {
                client.putJson("/api/v1/settings/models/${URLEncoder.encode(editing.str("id"), "UTF-8")}", body)
            } else {
                client.postJson("/api/v1/settings/models", body)
            }
            saving = false
            result.onSuccess { onSaved() }
                .onFailure { error = "保存失败：${it.message}" }
        }
    }

    fun testConnection() {
        val target = editing ?: return
        testResult = "测试中…"
        scope.launch {
            client.postJson("/api/v1/settings/models/${URLEncoder.encode(target.str("id"), "UTF-8")}/test")
                .onSuccess { testResult = "连接成功（HTTP ${it.optInt("status", 200)}）" }
                .onFailure { testResult = it.message?.ifBlank { "连接失败" } ?: "连接失败" }
        }
    }

    JarvisDialog(title = if (editing != null) "编辑模型" else "添加模型", onDismiss = onDismiss) {
        Text("能力", fontSize = 12.sp, color = JarvisMuted)
        Spacer(Modifier.height(5.dp))
        PillChooser(MODEL_CAPABILITIES, capability) { capability = it; error = "" }
        Spacer(Modifier.height(10.dp))

        if (capability == "chat") {
            DialogField(
                label = "LLM 配置（JSON）",
                value = configText,
                onChange = { configText = it },
                placeholder = if (rawEditing) "已保存一份配置；留空保持不变，粘贴新的整段 JSON 会覆盖" else "{\n  \"env\": {\n    \"ANTHROPIC_BASE_URL\": \"https://...\",\n    \"ANTHROPIC_AUTH_TOKEN\": \"...\"\n  },\n  \"model\": \"opus\"\n}",
                singleLine = false,
                minLines = 6,
            )
            HintText("整段 JSON 加密保存，不拆分字段；兼容 Claude Code settings 格式（env.ANTHROPIC_* / model）。编辑时留空表示保持原配置。")
            DialogField(
                label = "上下文窗口（tokens，留空 = 模型默认）",
                value = contextWindow,
                onChange = { contextWindow = it.filter { c -> c.isDigit() } },
                placeholder = "例如 500000",
            )
        } else {
            DialogField("名称", name, { name = it }, placeholder = "例如 Claude / GPT-4o")
            Text("Provider", fontSize = 12.sp, color = JarvisMuted)
            Spacer(Modifier.height(5.dp))
            PillChooser(MODEL_PROVIDERS, provider) { provider = it }
            Spacer(Modifier.height(10.dp))
            DialogField("Base URL", baseUrl, { baseUrl = it }, placeholder = "https://api.anthropic.com")
            DialogField("模型名", modelId, { modelId = it }, placeholder = "claude-sonnet-4-5")
            DialogField("API Key", apiKey, { apiKey = it }, placeholder = "留空表示不修改")
        }
        JarvisCheckRow("启用", enabled) { enabled = it }
        HintText(
            if (capability == "chat") {
                "对话模型直接粘贴 JSON；测试连接在保存后进行。"
            } else {
                "图片/视频/语音模型先保存配置，实际 provider 适配在下一阶段。"
            },
        )
        if (testResult.isNotBlank()) HintText(testResult)
        if (error.isNotBlank()) HintText(error, error = true)
        Spacer(Modifier.height(6.dp))
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            GhostButton("测试连接", onClick = { testConnection() }, compact = true)
            Spacer(Modifier.weight(1f))
            GhostButton("取消", onClick = onDismiss)
            Spacer(Modifier.width(8.dp))
            PrimaryButton(if (saving) "保存中…" else "保存", enabled = !saving, onClick = { save() })
        }
    }
}
