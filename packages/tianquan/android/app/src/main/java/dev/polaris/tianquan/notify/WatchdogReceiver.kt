package dev.polaris.tianquan.notify

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import dev.polaris.tianquan.data.AppPrefs

/** 看门狗：15 分钟定时唤醒，保底重新拉起前台服务（进程被杀后兜底）。 */
class WatchdogReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val prefs = AppPrefs(context)
        if (prefs.token.isNotBlank()) {
            runCatching { NotifyService.start(context) }
        }
    }
}
