package dev.polaris.tianquan.net

import android.content.Context
import dev.polaris.tianquan.PermissionHelper
import dev.polaris.tianquan.data.AppPrefs
import dev.polaris.tianquan.native.AppUpdater
import dev.polaris.tianquan.native.NativeTools
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import dev.polaris.tianquan.notify.DeviceEvents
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
 * 当前能力：定位 / 短信 / 闹钟 / 通知 / App 自更新（下载校验后发通知拉起安装器） / App 状态；
 * 反方向上报告警事件 device_event（通知监听 / 短信到达）。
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

    @Volatile private var ws: WebSocket? = null
    @Volatile private var ready = false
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
        "android.app.status",
    )

    fun start() {
        if (prefs.deviceToken.isBlank()) return
        enabled = true
        connect()
    }

    fun stop() {
        enabled = false
        ready = false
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
                "hello_ack" -> {
                    ready = true
                    startHeartbeat(webSocket)
                    // 通道就绪：把通知监听 / 短信到达攒下的 device_event 按序补发
                    runCatching { DeviceEvents.flush(context) }
                }
                "heartbeat_ack" -> Unit
                "call" -> handleCall(webSocket, msg)
            }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            if (ws === webSocket) { ws = null; ready = false }
            heartbeatJob?.cancel()
            scheduleReconnect()
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            if (ws === webSocket) { ws = null; ready = false }
            heartbeatJob?.cancel()
            scheduleReconnect()
        }
    }

    /** 把手机端事件（通知监听 / 短信到达）经设备通道发给天枢；通道没就绪返回 false（由调用方留队列） */
    fun sendDeviceEvent(event: JSONObject): Boolean {
        if (!ready) return false
        val webSocket = ws ?: return false
        return try {
            val msg = JSONObject(event.toString()).put("type", "device_event")
            webSocket.send(msg.toString())
        } catch (_: Exception) {
            false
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
                    "android.app.status" -> native.appStatus()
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
                val errMsg = response.exceptionOrNull()?.message ?: "工具失败"
                payload.put("ok", false).put("error", errMsg)
                // 缺权限被拒：顺手请求授权（前台直接弹系统授权框；后台发通知让主人点进来授权）
                when {
                    errMsg.contains("LOCATION_PERMISSION_DENIED") -> PermissionHelper.request(context, PermissionHelper.REQ_LOCATION)
                    errMsg.contains("SMS_PERMISSION_DENIED") -> PermissionHelper.request(context, PermissionHelper.REQ_SMS)
                }
            }
            webSocket.send(payload.toString())
        }
    }
}
