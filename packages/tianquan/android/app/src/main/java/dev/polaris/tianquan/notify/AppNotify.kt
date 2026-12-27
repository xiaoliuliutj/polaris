package dev.polaris.tianquan.notify

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import dev.polaris.tianquan.MainActivity
import dev.polaris.tianquan.R

/**
 * 系统通知统一出口（消息回复 / 日程提醒 / 定时任务结果 / 设备事件）：
 *   - 渠道 polaris_messages 用 IMPORTANCE_HIGH（横幅弹出）；旧渠道重要性偏低时删掉重建
 *   - 去重：同一 key 或同一正文只弹一次（UI 与前台服务都会收到同一事件）
 *   - 空正文不通知（静默回合没有消息正文）
 */
object AppNotify {
    private const val CHANNEL_MESSAGES = "polaris_messages"
    private const val SEEN_MAX = 60
    private val seen = ArrayDeque<String>()

    /** 确认消息渠道是高重要性（横幅弹出）；渠道重要性创建后不能改，只能删掉重建 */
    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val existing = manager.getNotificationChannel(CHANNEL_MESSAGES)
        if (existing != null && existing.importance < NotificationManager.IMPORTANCE_HIGH) {
            manager.deleteNotificationChannel(CHANNEL_MESSAGES)
        }
        if (existing == null || existing.importance < NotificationManager.IMPORTANCE_HIGH) {
            val channel = NotificationChannel(CHANNEL_MESSAGES, "Polaris 消息", NotificationManager.IMPORTANCE_HIGH)
            channel.description = "消息回复、日程提醒与定时任务结果"
            manager.createNotificationChannel(channel)
        }
    }

    fun message(context: Context, key: String, title: String, body: String) {
        val text = body.trim()
        if (text.isEmpty()) return
        val textKey = "t:" + text.take(200).hashCode()
        synchronized(seen) {
            if ((key.isNotEmpty() && seen.contains(key)) || seen.contains(textKey)) return
            if (key.isNotEmpty()) remember(key)
            remember(textKey)
        }
        ensureChannel(context)
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val pending = PendingIntent.getActivity(
            context,
            0,
            Intent(context, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_MESSAGES)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(title.ifBlank { "Polaris" })
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setContentIntent(pending)
            .setAutoCancel(true)
            .build()
        runCatching { manager.notify((System.currentTimeMillis() % Int.MAX_VALUE).toInt(), notification) }
    }

    private fun remember(key: String) {
        seen.addLast(key)
        while (seen.size > SEEN_MAX) seen.removeFirst()
    }
}
