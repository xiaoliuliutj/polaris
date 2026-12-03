package dev.polaris.tianquan.notify

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import dev.polaris.tianquan.data.AppPrefs

/** 开机后若已登录，拉起前台服务（厂商可能限制，失败不致命）。 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val prefs = AppPrefs(context)
        if (prefs.token.isNotBlank()) {
            runCatching { NotifyService.start(context) }
        }
    }
}
