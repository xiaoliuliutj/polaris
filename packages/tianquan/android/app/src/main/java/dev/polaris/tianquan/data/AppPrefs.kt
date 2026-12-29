package dev.polaris.tianquan.data

import android.content.Context

/**
 * 本地设置与轻量缓存。
 * 令牌只存本机；消息缓存先用 JSON 字符串，后续可换 Room（接口不变）。
 */
class AppPrefs(context: Context) {
    private val sp = context.getSharedPreferences("polaris", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = sp.getString("serverUrl", "") ?: ""
        set(value) { sp.edit().putString("serverUrl", value.trim().trimEnd('/')).apply() }

    var token: String
        get() = sp.getString("token", "") ?: ""
        set(value) { sp.edit().putString("token", value).apply() }

    var username: String
        get() = sp.getString("username", "") ?: ""
        set(value) { sp.edit().putString("username", value).apply() }

    var messagesJson: String
        get() = sp.getString("messages", "[]") ?: "[]"
        set(value) { sp.edit().putString("messages", value).apply() }

    var deviceToken: String
        get() = sp.getString("deviceToken", "") ?: ""
        set(value) { sp.edit().putString("deviceToken", value).apply() }

    var deviceId: String
        get() = sp.getString("deviceId", "") ?: ""
        set(value) { sp.edit().putString("deviceId", value).apply() }

    fun clearSession() {
        sp.edit().remove("token").remove("messages").apply()
    }

    fun clearDevice() {
        sp.edit().remove("deviceToken").remove("deviceId").apply()
    }
}
