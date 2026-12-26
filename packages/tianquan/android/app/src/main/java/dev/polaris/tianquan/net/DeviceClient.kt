package dev.polaris.tianquan.net

import android.content.Context
import dev.polaris.tianquan.data.AppPrefs
import dev.polaris.tianquan.native.AppUpdater
import dev.polaris.tianquan.native.NativeTools
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * 天权作为执行设备连接 /ws/device。
 *
 * 当前能力：定位 / 短信 / 闹钟 / 通知 / App 自更新（下载校验后发通知拉起安装器）。
 */
class DeviceClient(
    private val context: Context,
    private val prefs: AppPrefs,
) {
    private val http = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .build()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val native = NativeTools(context)

    private var ws: WebSocket? = null
    private var enabled = false
    private var heartbeatJob: Job? = null
    private var reconnectJob: Job? = null

    val caps = listOf(
        "android.location",
        "android.sms.list",
        "android.sms.search",
        "android.sms.read",
        "android.alarm.set",
        "android.notify",
        "android.app.update",
    )

    fun start() {
        if (prefs.deviceToken.isBlank()) return
        enabled = true
        connect()
    }

    fun stop() {
        enabled = false
        reconnectJob?.cancel()
        heartbeatJob?.cancel()
        ws?.close(1000, "bye")
        ws = null
    }

    private fun connect() {
        if (ws != null) return
        val base = prefs.serverUrl
        if (base.isBlank() || prefs.deviceToken.isBlank()) return
        val url = base.replaceFirst("http", "ws") + "/ws/device"
        ws = http.newWebSocket(Request.Builder().url(url).build(), listener)
    }

    private val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            webSocket.send(JSONObject().put("type", "auth").put("token", prefs.deviceToken).toString())
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val msg = runCatching { JSONObject(text) }.getOrNull() ?: return
            when (msg.optString("type")) {
                "auth_ok" -> {
                    val hello = JSONObject()
                        .put("type", "hello")
                        .put("deviceId", prefs.deviceId)
                        .put("name", "Tianquan (Android)")
                        .put("caps", org.json.JSONArray(caps))
                        .put("platform", "android")
                        .put("protocol", 1)
                    webSocket.send(hello.toString())
                }
                "hello_ack" -> startHeartbeat(webSocket)
                "heartbeat_ack" -> Unit
                "call" -> handleCall(webSocket, msg)
            }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            ws = null
            heartbeatJob?.cancel()
            scheduleReconnect()
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            ws = null
            heartbeatJob?.cancel()
            scheduleReconnect()
        }
    }

    private fun startHeartbeat(webSocket: WebSocket) {
        heartbeatJob?.cancel()
        heartbeatJob = scope.launch {
            while (true) {
                delay(10000)
                webSocket.send(JSONObject().put("type", "heartbeat").put("ts", System.currentTimeMillis()).toString())
            }
        }
    }

    private fun scheduleReconnect() {
        if (!enabled) return
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            delay(3000)
            if (enabled) connect()
        }
    }

    private fun handleCall(webSocket: WebSocket, msg: JSONObject) {
        val callId = msg.optString("callId")
        val tool = msg.optString("tool")
        val args = msg.optJSONObject("args") ?: JSONObject()
        scope.launch {
            val response = runCatching {
                when (tool) {
                    "android.location" -> native.location(args.optBoolean("fresh", false))
                    "android.sms.list" -> native.listSms(args.optInt("limit", 10), args.optString("folder", "inbox"))
                    "android.sms.search" -> native.searchSms(args.optString("keyword"), args.optInt("limit", 10))
                    "android.sms.read" -> native.readSms(args.optLong("id"))
                    "android.alarm.set" -> native.setAlarm(
                        args.optInt("hour"),
                        args.optInt("minute"),
                        args.optString("label", "Polaris 闹钟"),
                        args.optBoolean("vibrate", true),
                    )
                    "android.notify" -> native.notify(args.optString("title"), args.optString("body"))
                    "android.app.update" -> {
                        val rawUrl = args.optString("url")
                        if (rawUrl.isBlank()) error("缺少安装包地址")
                        val url = if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) rawUrl else prefs.serverUrl + rawUrl
                        AppUpdater.downloadAndNotify(
                            context,
                            url,
                            args.optString("sha256"),
                            args.optString("fileName", "Polaris-Tianquan.apk"),
                            args.optString("version", ""),
                        )
                    }
                    else -> error("UNKNOWN_TOOL")
                }
            }
            val payload = JSONObject().put("type", "result").put("callId", callId)
            if (response.isSuccess) {
                payload.put("ok", true).put("data", response.getOrThrow())
            } else {
                payload.put("ok", false).put("error", response.exceptionOrNull()?.message ?: "工具失败")
            }
            webSocket.send(payload.toString())
        }
    }
}
