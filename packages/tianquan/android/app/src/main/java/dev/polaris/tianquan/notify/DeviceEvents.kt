package dev.polaris.tianquan.notify

import android.content.Context
import dev.polaris.tianquan.PolarisApplication
import org.json.JSONArray
import org.json.JSONObject

/**
 * 手机端被动事件队列（通知监听 / 短信到达 → device_event）。
 *
 * 事件先落 SharedPreferences（pendingDeviceEvents）再尝试经 /ws/device 发给天枢；
 * 设备通道没连上就留在队列里，等 DeviceClient 握手完成（hello_ack）或用户解锁后重连时按序补发。
 * 事件字段：{ id, kind, package, app, title, text, at }，kind ∈ sms_received / payment_notification /
 * ticket_notification / email_notification。
 */
object DeviceEvents {
    private const val PREFS = "polaris"
    private const val KEY = "pendingDeviceEvents"
    private const val MAX_PENDING = 50

    private fun readArray(raw: String?): JSONArray {
        return try {
            JSONArray(raw ?: "[]")
        } catch (e: Exception) {
            JSONArray()
        }
    }

    /** 入队并尝试立即发送（设备通道未连接则留在队列里） */
    fun queue(context: Context, event: JSONObject) {
        val app = context.applicationContext
        synchronized(this) {
            val sp = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val arr = readArray(sp.getString(KEY, "[]"))
            arr.put(event)
            while (arr.length() > MAX_PENDING) arr.remove(0)
            sp.edit().putString(KEY, arr.toString()).apply()
        }
        flush(app)
    }

    fun pendingCount(context: Context): Int {
        val sp = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        return readArray(sp.getString(KEY, "[]")).length()
    }

    /** 按顺序把队列里的事件发给设备通道；返回本次成功发送的条数（遇到未连接就停，保留剩余） */
    @Synchronized
    fun flush(context: Context): Int {
        val app = context.applicationContext as? PolarisApplication ?: return 0
        val sp = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val arr = readArray(sp.getString(KEY, "[]"))
        if (arr.length() == 0) return 0
        val remaining = JSONArray()
        var sent = 0
        var blocked = false
        for (i in 0 until arr.length()) {
            val ev = arr.optJSONObject(i) ?: continue
            if (!blocked && app.deviceClient.sendDeviceEvent(ev)) {
                sent += 1
            } else {
                blocked = true
                remaining.put(ev)
            }
        }
        sp.edit().putString(KEY, remaining.toString()).apply()
        return sent
    }
}
