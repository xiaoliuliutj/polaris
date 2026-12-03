package dev.polaris.tianquan.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import dev.polaris.tianquan.PolarisApplication
import dev.polaris.tianquan.data.ChatMessage
import dev.polaris.tianquan.native.NativeTools
import dev.polaris.tianquan.notify.NotifyService
import kotlinx.coroutines.delay
import org.json.JSONObject
import java.util.UUID

@Composable
fun PolarisApp() {
    val app = LocalContext.current.applicationContext as PolarisApplication
    val prefs = app.prefs
    val client = app.client
    val native = remember { NativeTools(app) }

    var loggedIn by remember { mutableStateOf(prefs.token.isNotBlank()) }
    var connected by remember { mutableStateOf(false) }
    val messages = remember { mutableStateListOf<ChatMessage>() }

    LaunchedEffect(Unit) {
        val cached = ChatMessage.listFromJson(prefs.messagesJson)
        if (cached.isNotEmpty()) messages.addAll(cached)
    }

    LaunchedEffect(loggedIn) {
        if (loggedIn) {
            client.connect()
            runCatching { NotifyService.start(app) }
        } else {
            client.disconnect()
            runCatching { NotifyService.stop(app) }
        }
    }

    LaunchedEffect(Unit) {
        client.events.collect { event ->
            when (event.type) {
                "auth_ok" -> connected = true
                "connection.failed", "connection.closed" -> connected = false

                "session.current" -> {
                    val arr = event.json.optJSONArray("messages") ?: return@collect
                    val loaded = mutableListOf<ChatMessage>()
                    for (i in 0 until arr.length()) {
                        val obj = arr.optJSONObject(i) ?: continue
                        val type = obj.optString("type", "assistant")
                        if (type !in setOf("user", "assistant", "tool", "system")) continue
                        loaded.add(
                            ChatMessage(
                                id = obj.optString("id", UUID.randomUUID().toString()),
                                seq = obj.optInt("seq"),
                                role = type,
                                text = obj.optString("text"),
                                ts = runCatching { java.time.Instant.parse(obj.optString("timestamp")).toEpochMilli() }
                                    .getOrDefault(System.currentTimeMillis()),
                            )
                        )
                    }
                    messages.clear()
                    messages.addAll(loaded)
                }

                "text.delta" -> {
                    val delta = event.json.optString("text")
                    val index = messages.indexOfLast { it.role == "assistant" && it.pending }
                    if (index >= 0) {
                        val current = messages[index]
                        messages[index] = current.copy(text = current.text + delta)
                    } else {
                        messages.add(
                            ChatMessage(
                                id = UUID.randomUUID().toString(),
                                role = "assistant",
                                text = delta,
                                pending = true,
                            )
                        )
                    }
                }

                "tool.call" -> {
                    val name = event.json.optString("name")
                    messages.add(
                        ChatMessage(
                            id = UUID.randomUUID().toString(),
                            role = "tool",
                            text = "调用工具：$name",
                        )
                    )
                }

                "tool.result" -> {
                    val ok = event.json.optBoolean("ok")
                    val detail = if (ok) event.json.optString("summary") else event.json.optJSONObject("error")?.optString("message").orEmpty()
                    messages.add(
                        ChatMessage(
                            id = UUID.randomUUID().toString(),
                            role = "tool",
                            text = if (ok) "工具完成：${detail.take(300)}" else "工具失败：${detail.take(300)}",
                        )
                    )
                }

                "turn.finished" -> {
                    val index = messages.indexOfLast { it.role == "assistant" && it.pending }
                    if (index >= 0) messages[index] = messages[index].copy(pending = false)
                    connected = true
                }

                "delivery" -> {
                    val content = event.json.optJSONObject("delivery")?.optString("content").orEmpty()
                    if (content.isNotBlank()) runCatching { native.notify("Polaris", content) }
                }

                "task.finished", "task.failed" -> {
                    val task = event.json.optJSONObject("task")
                    val prompt = task?.optString("prompt").orEmpty()
                    val status = if (event.type == "task.finished") "完成" else "失败"
                    if (prompt.isNotBlank()) runCatching { native.notify("任务$status", prompt.take(120)) }
                }

                "turn.failed" -> {
                    val index = messages.indexOfLast { it.role == "assistant" && it.pending }
                    if (index >= 0) messages[index] = messages[index].copy(pending = false)
                    val err = event.json.optJSONObject("error")
                    messages.add(
                        ChatMessage(
                            id = UUID.randomUUID().toString(),
                            role = "system",
                            text = "回合失败：${err?.optString("code").orEmpty()} ${err?.optString("message").orEmpty()}",
                        )
                    )
                }
            }
        }
    }

    LaunchedEffect(messages.size, messages.lastOrNull()?.text) {
        delay(50)
        prefs.messagesJson = ChatMessage.listToJson(messages)
    }

    if (!loggedIn) {
        LoginScreen(
            defaultServer = prefs.serverUrl,
            defaultUsername = prefs.username,
            client = client,
            onLogin = { server, username, token ->
                prefs.serverUrl = server
                prefs.username = username
                prefs.token = token
                loggedIn = true
                client.connect()
            },
        )
    } else {
        MainScreen(
            client = client,
            prefs = prefs,
            messages = messages,
            connected = connected,
            onSend = { text ->
                val messageId = UUID.randomUUID().toString()
                messages.add(ChatMessage(id = messageId, role = "user", text = text))
                val sent = client.sendChat(text)
                if (sent == null) {
                    messages.add(
                        ChatMessage(
                            id = UUID.randomUUID().toString(),
                            role = "system",
                            text = "发送失败：连接尚未建立",
                        )
                    )
                }
            },
            onLogout = {
                client.disconnect()
                prefs.clearSession()
                messages.clear()
                connected = false
                loggedIn = false
            },
        )
    }
}
