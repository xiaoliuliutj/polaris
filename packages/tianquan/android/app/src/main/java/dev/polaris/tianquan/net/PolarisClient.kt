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
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

/**
 * 天权与天枢的连接（Jarvis App v1 协议，与 /app/ 前端同一套接口）：
 *   - REST：/api/v1/ 下的接口（Bearer token）；发消息、审批决策、会话/用量/日程等
 *   - WebSocket：/ws?token=...&device=...；服务端推 hello / turn_status / approval_request /
 *     assistant / error（另转发 delivery / task.* 给通知用）
 *
 * 事件以 ServerEvent 抛出，UI 只订阅事件，不直接解析 WebSocket。
 */
class PolarisClient(private val prefs: AppPrefs) {
    data class LoginResult(val token: String, val username: String, val role: String)
    data class ServerEvent(val type: String, val json: JSONObject)

    private val http = OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(180, TimeUnit.SECONDS)
        .writeTimeout(180, TimeUnit.SECONDS)
        .callTimeout(180, TimeUnit.SECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .build()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val _events = MutableSharedFlow<ServerEvent>(extraBufferCapacity = 128)
    val events = _events.asSharedFlow()

    private var ws: WebSocket? = null
    private var shouldReconnect = false
    private var reconnectJob: Job? = null
    private val jsonType = "application/json; charset=utf-8".toMediaType()

    private fun baseUrl(): String = prefs.serverUrl.trimEnd('/')

    /** v1 失败响应是 { ok:false, error:"文案" }；北极星原生 /api/ 接口是 { ok:false, error:{code,message} } */
    private fun errorMessage(json: JSONObject, code: Int): String {
        val v1 = json.optString("error")
        if (v1.isNotBlank()) return v1
        val native = json.optJSONObject("error")?.optString("message").orEmpty()
        if (native.isNotBlank()) return native
        return "请求失败（HTTP $code）"
    }

    suspend fun login(baseUrl: String, username: String, password: String): Result<LoginResult> =
        withContext(Dispatchers.IO) {
            runCatching {
                val body = JSONObject()
                    .put("account", username)
                    .put("password", password)
                    .toString()
                val request = Request.Builder()
                    .url(baseUrl.trimEnd('/') + "/api/v1/auth/login")
                    .post(body.toRequestBody(jsonType))
                    .build()
                http.newCall(request).execute().use { res ->
                    val text = res.body?.string().orEmpty()
                    val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
                    val tokenId = json.optString("tokenId")
                    if (!res.isSuccessful || tokenId.isBlank()) {
                        error(errorMessage(json, res.code).ifBlank { "登录失败（HTTP ${res.code}）" })
                    }
                    val user = json.optJSONObject("user") ?: JSONObject()
                    LoginResult(
                        token = tokenId,
                        username = user.optString("username", username),
                        role = user.optString("role", "user"),
                    )
                }
            }
        }

    suspend fun register(baseUrl: String, account: String, password: String, invite: String): Result<LoginResult> =
        withContext(Dispatchers.IO) {
            runCatching {
                val body = JSONObject()
                    .put("account", account)
                    .put("password", password)
                    .put("invite", invite)
                    .toString()
                val request = Request.Builder()
                    .url(baseUrl.trimEnd('/') + "/api/v1/auth/register")
                    .post(body.toRequestBody(jsonType))
                    .build()
                http.newCall(request).execute().use { res ->
                    val text = res.body?.string().orEmpty()
                    val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
                    val tokenId = json.optString("tokenId")
                    if (!res.isSuccessful || tokenId.isBlank()) {
                        error(errorMessage(json, res.code).ifBlank { "注册失败（HTTP ${res.code}）" })
                    }
                    val user = json.optJSONObject("user") ?: JSONObject()
                    LoginResult(
                        token = tokenId,
                        username = user.optString("username", account),
                        role = user.optString("role", "user"),
                    )
                }
            }
        }

    /**
     * 带 Bearer 令牌的 JSON 请求，返回完整响应。
     * v1 接口字段铺在顶层；北极星原生 /api/ 接口的载荷在 data 里（调用方自己取）。
     * 失败判据：HTTP 非 2xx，或响应里 ok === false。
     */
    suspend fun request(method: String, path: String, body: JSONObject? = null): Result<JSONObject> =
        withContext(Dispatchers.IO) {
            runCatching {
                val builder = Request.Builder()
                    .url(baseUrl() + path)
                    .header("authorization", "Bearer ${prefs.token}")
                when (method.uppercase()) {
                    "GET" -> builder.get()
                    "DELETE" -> builder.delete()
                    "PUT" -> builder.put((body ?: JSONObject()).toString().toRequestBody(jsonType))
                    else -> builder.post((body ?: JSONObject()).toString().toRequestBody(jsonType))
                }
                http.newCall(builder.build()).execute().use { res ->
                    val text = res.body?.string().orEmpty()
                    val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
                    if (!res.isSuccessful || (json.has("ok") && !json.optBoolean("ok"))) {
                        error(errorMessage(json, res.code))
                    }
                    json
                }
            }
        }

    suspend fun getJson(path: String): Result<JSONObject> = request("GET", path)

    suspend fun postJson(path: String, body: JSONObject = JSONObject()): Result<JSONObject> = request("POST", path, body)

    suspend fun putJson(path: String, body: JSONObject = JSONObject()): Result<JSONObject> = request("PUT", path, body)

    suspend fun deleteJson(path: String): Result<JSONObject> = request("DELETE", path)

    /** 发消息（v1：REST；clientMessageId 作幂等键；attachmentIds 为已上传附件的 id；回复走 WS 的 assistant 事件） */
    suspend fun sendChat(text: String, clientMessageId: String, attachmentIds: List<String> = emptyList()): Result<JSONObject> {
        val body = JSONObject().put("text", text).put("clientMessageId", clientMessageId)
        if (attachmentIds.isNotEmpty()) {
            val arr = JSONArray()
            attachmentIds.forEach { arr.put(it) }
            body.put("attachmentIds", arr)
        }
        return postJson("/api/v1/session/message", body)
    }

    /** 上传附件（v1: POST /api/v1/upload，原始字节 + X-File-Name 头）→ { id, fileName, mime, size, url } */
    suspend fun uploadAttachment(fileName: String, mime: String, bytes: ByteArray): Result<JSONObject> =
        withContext(Dispatchers.IO) {
            runCatching {
                val request = Request.Builder()
                    .url(baseUrl() + "/api/v1/upload")
                    .header("authorization", "Bearer ${prefs.token}")
                    .header("x-file-name", URLEncoder.encode(fileName, "UTF-8"))
                    .post(bytes.toRequestBody((mime.ifBlank { "application/octet-stream" }).toMediaType()))
                    .build()
                http.newCall(request).execute().use { res ->
                    val text = res.body?.string().orEmpty()
                    val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
                    if (!res.isSuccessful || (json.has("ok") && !json.optBoolean("ok"))) {
                        error(errorMessage(json, res.code))
                    }
                    json
                }
            }
        }

    /** 下载媒体（v1: /api/v1/media/<id>?token=）→ 原图字节 */
    suspend fun fetchMedia(mediaId: String): Result<ByteArray> =
        withContext(Dispatchers.IO) {
            runCatching {
                val url = baseUrl() + "/api/v1/media/" + URLEncoder.encode(mediaId, "UTF-8") +
                    "?token=" + URLEncoder.encode(prefs.token, "UTF-8")
                val request = Request.Builder().url(url).get().build()
                http.newCall(request).execute().use { res ->
                    if (!res.isSuccessful) error("媒体下载失败（HTTP ${res.code}）")
                    res.body?.bytes() ?: ByteArray(0)
                }
            }
        }

    // ---- 北极星原生接口（v1 没有对应能力：设备配对） ----

    suspend fun requestPairing(): Result<JSONObject> = postJson(
        "/api/pair/init",
        JSONObject()
            .put("name", "Tianquan (Android)")
            .put("platform", "android"),
    ).map { it.optJSONObject("data") ?: JSONObject() }

    suspend fun pairingStatus(pairId: String): Result<JSONObject> =
        getJson("/api/pair/status?pairId=${URLEncoder.encode(pairId, "UTF-8")}")
            .map { it.optJSONObject("data") ?: JSONObject() }

    // ---- WebSocket ----

    /** 看门狗用：WS 是否还连着（连着则不用重连） */
    fun isConnected(): Boolean = ws != null

    fun connect() {
        if (ws != null) return
        val base = prefs.serverUrl
        if (base.isBlank() || prefs.token.isBlank()) return
        shouldReconnect = true
        val token = URLEncoder.encode(prefs.token, "UTF-8")
        val device = URLEncoder.encode(prefs.deviceId.ifBlank { "tianquan-android" }, "UTF-8")
        val wsUrl = base.trimEnd('/').replaceFirst("http", "ws") + "/ws?token=$token&device=$device"
        val request = Request.Builder().url(wsUrl).build()
        ws = http.newWebSocket(request, listener)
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
        override fun onMessage(webSocket: WebSocket, text: String) {
            val json = runCatching { JSONObject(text) }.getOrNull() ?: return
            emit(json.optString("type"), json)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            ws = null
            emit("connection.failed", JSONObject().put("message", t.message ?: "连接失败"))
            scheduleReconnect()
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            ws = null
            emit("connection.closed", JSONObject().put("code", code).put("reason", reason))
            if (code == 4401) {
                // v1 的 4401 = 登录失效：不再重连，等用户重新登录
                shouldReconnect = false
                return
            }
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
