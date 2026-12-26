package dev.polaris.tianquan.net

import dev.polaris.tianquan.data.AppPrefs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * 天权与天枢的连接：
 *   - REST：登录
 *   - WebSocket：认证、会话同步、聊天流式事件
 *
 * 事件以 ServerEvent 抛出，UI 只订阅事件，不直接解析 WebSocket。
 */
class PolarisClient(private val prefs: AppPrefs) {
    data class LoginResult(val token: String, val username: String, val role: String)
    data class ServerEvent(val type: String, val json: JSONObject)

    private val http = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .build()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val _events = MutableSharedFlow<ServerEvent>(extraBufferCapacity = 128)
    val events = _events.asSharedFlow()

    private var ws: WebSocket? = null
    private var shouldReconnect = false
    private var reconnectJob: Job? = null
    private val jsonType = "application/json; charset=utf-8".toMediaType()

    suspend fun login(baseUrl: String, username: String, password: String): Result<LoginResult> =
        withContext(Dispatchers.IO) {
            runCatching {
                val body = JSONObject()
                    .put("username", username)
                    .put("password", password)
                    .toString()
                val request = Request.Builder()
                    .url(baseUrl.trimEnd('/') + "/api/login")
                    .post(body.toRequestBody(jsonType))
                    .build()
                http.newCall(request).execute().use { res ->
                    val text = res.body?.string().orEmpty()
                    val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
                    if (!res.isSuccessful || !json.optBoolean("ok")) {
                        val message = json.optJSONObject("error")?.optString("message")
                            ?: "登录失败（HTTP ${res.code}）"
                        error(message)
                    }
                    val data = json.getJSONObject("data")
                    val user = data.getJSONObject("user")
                    LoginResult(
                        token = data.getString("token"),
                        username = user.optString("username"),
                        role = user.optString("role", "user"),
                    )
                }
            }
        }

    suspend fun getJson(path: String): Result<JSONObject> = withContext(Dispatchers.IO) {
        runCatching {
            val request = Request.Builder()
                .url(prefs.serverUrl.trimEnd('/') + path)
                .header("authorization", "Bearer ${prefs.token}")
                .build()
            http.newCall(request).execute().use { res ->
                val text = res.body?.string().orEmpty()
                val json = JSONObject(text)
                if (!res.isSuccessful || !json.optBoolean("ok")) {
                    error(json.optJSONObject("error")?.optString("message") ?: "请求失败（HTTP ${res.code}）")
                }
                json.optJSONObject("data") ?: JSONObject()
            }
        }
    }

    suspend fun postJson(path: String, body: JSONObject = JSONObject()): Result<JSONObject> =
        withContext(Dispatchers.IO) {
            runCatching {
                val request = Request.Builder()
                    .url(prefs.serverUrl.trimEnd('/') + path)
                    .header("authorization", "Bearer ${prefs.token}")
                    .post(body.toString().toRequestBody(jsonType))
                    .build()
                http.newCall(request).execute().use { res ->
                    val text = res.body?.string().orEmpty()
                    val json = JSONObject(text)
                    if (!res.isSuccessful || !json.optBoolean("ok")) {
                        error(json.optJSONObject("error")?.optString("message") ?: "请求失败（HTTP ${res.code}）")
                    }
                    json.optJSONObject("data") ?: JSONObject()
                }
            }
        }

    suspend fun deleteJson(path: String): Result<JSONObject> = withContext(Dispatchers.IO) {
        runCatching {
            val request = Request.Builder()
                .url(prefs.serverUrl.trimEnd('/') + path)
                .header("authorization", "Bearer ${prefs.token}")
                .delete()
                .build()
            http.newCall(request).execute().use { res ->
                val text = res.body?.string().orEmpty()
                val json = JSONObject(text)
                if (!res.isSuccessful || !json.optBoolean("ok")) {
                    error(json.optJSONObject("error")?.optString("message") ?: "请求失败（HTTP ${res.code}）")
                }
                json.optJSONObject("data") ?: JSONObject()
            }
        }
    }

    suspend fun requestPairing(): Result<JSONObject> = postJson(
        "/api/pair/init",
        JSONObject()
            .put("name", "Tianquan (Android)")
            .put("platform", "android"),
    )

    suspend fun pairingStatus(pairId: String): Result<JSONObject> = withContext(Dispatchers.IO) {
        runCatching {
            val encoded = java.net.URLEncoder.encode(pairId, "UTF-8")
            val request = Request.Builder()
                .url(prefs.serverUrl.trimEnd('/') + "/api/pair/status?pairId=$encoded")
                .build()
            http.newCall(request).execute().use { res ->
                val json = JSONObject(res.body?.string().orEmpty())
                if (!res.isSuccessful || !json.optBoolean("ok")) {
                    error(json.optJSONObject("error")?.optString("message") ?: "配对状态查询失败")
                }
                json.optJSONObject("data") ?: JSONObject()
            }
        }
    }

    fun connect() {
        if (ws != null) return
        val base = prefs.serverUrl
        if (base.isBlank() || prefs.token.isBlank()) return
        shouldReconnect = true
        val wsUrl = base.replaceFirst("http", "ws") + "/ws/client"
        val request = Request.Builder().url(wsUrl).build()
        ws = http.newWebSocket(request, listener)
    }

    fun sendChat(text: String): String? {
        val socket = ws ?: return null
        val messageId = UUID.randomUUID().toString()
        val payload = JSONObject()
            .put("type", "chat.send")
            .put("requestId", UUID.randomUUID().toString())
            .put("messageId", messageId)
            .put("text", text)
            .put("sourceDevice", "tianquan")
            .toString()
        return if (socket.send(payload)) messageId else null
    }

    fun requestSession() {
        ws?.send(JSONObject().put("type", "session.current").toString())
    }

    fun disconnect() {
        shouldReconnect = false
        reconnectJob?.cancel()
        reconnectJob = null
        ws?.close(1000, "bye")
        ws = null
    }

    private fun emit(type: String, json: JSONObject) {
        _events.tryEmit(ServerEvent(type, json))
    }

    private val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            val auth = JSONObject()
                .put("type", "auth")
                .put("token", prefs.token)
                .toString()
            webSocket.send(auth)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val json = runCatching { JSONObject(text) }.getOrNull() ?: return
            val type = json.optString("type")
            if (type == "auth_ok") {
                webSocket.send(
                    JSONObject()
                        .put("type", "client_hello")
                        .put("clientId", "tianquan-android")
                        .toString()
                )
            }
            emit(type, json)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            ws = null
            emit("connection.failed", JSONObject().put("message", t.message ?: "连接失败"))
            scheduleReconnect()
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            ws = null
            emit("connection.closed", JSONObject().put("code", code).put("reason", reason))
            scheduleReconnect()
        }
    }

    private fun scheduleReconnect() {
        if (!shouldReconnect) return
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            delay(2000)
            if (shouldReconnect) connect()
        }
    }
}
