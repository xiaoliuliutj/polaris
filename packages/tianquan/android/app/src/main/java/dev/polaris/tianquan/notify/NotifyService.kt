package dev.polaris.tianquan.notify

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import dev.polaris.tianquan.MainActivity
import dev.polaris.tianquan.PolarisApplication
import dev.polaris.tianquan.R
import dev.polaris.tianquan.data.AppPrefs
import dev.polaris.tianquan.net.DeviceClient
import dev.polaris.tianquan.net.PolarisClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * 天权前台服务：
 *   - 常驻通知，降低进程被系统回收概率
 *   - 托管 DeviceClient（执行设备通道）
 *   - 托管一条客户端 WS，接收 delivery/task 结果并发通知
 */
class NotifyService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var prefs: AppPrefs
    private lateinit var client: PolarisClient
    private lateinit var deviceClient: DeviceClient

    override fun onCreate() {
        super.onCreate()
        serviceRunning = true
        createChannels()
        prefs = AppPrefs(this)
        client = PolarisClient(prefs)
        // 设备通道共用应用级 DeviceClient（避免同一 deviceId 重复连接互相顶掉）
        deviceClient = (application as PolarisApplication).deviceClient

        if (prefs.deviceToken.isNotBlank()) deviceClient.start()
        scheduleWatchdog()
        // 15 分钟看门狗：WS 断了就重连（配合 AlarmManager 保底拉起服务）
        scope.launch {
            while (true) {
                delay(15 * 60 * 1000L)
                if (prefs.token.isNotBlank() && !client.isConnected()) client.connect()
                if (prefs.deviceToken.isNotBlank()) deviceClient.start()
            }
        }
        if (prefs.token.isNotBlank()) {
            client.connect()
            scope.launch {
                client.events.collect { event ->
                    when (event.type) {
                        "delivery" -> {
                            val data = event.json.optJSONObject("delivery")
                            val content = data?.optString("content").orEmpty()
                            if (content.isNotBlank()) notifyMessage("Polaris", content)
                        }
                        "task.finished", "task.failed" -> {
                            val task = event.json.optJSONObject("task")
                            val prompt = task?.optString("prompt").orEmpty()
                            if (prompt.isNotBlank()) {
                                notifyMessage(
                                    if (event.type == "task.finished") "任务完成" else "任务失败",
                                    prompt.take(120),
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForeground(NOTIFICATION_ID, buildForegroundNotification())
        try {
            DeviceEvents.flush(this)
        } catch (_: Exception) {
        }
        return START_STICKY
    }

    /** 看门狗闹钟：15 分钟后唤醒 WatchdogReceiver 重新拉起服务（无需精确闹钟权限） */
    private fun scheduleWatchdog() {
        runCatching {
            val am = getSystemService(Context.ALARM_SERVICE) as AlarmManager
            val pi = PendingIntent.getBroadcast(
                this,
                WATCHDOG_REQUEST_CODE,
                Intent(this, WatchdogReceiver::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, System.currentTimeMillis() + 15 * 60 * 1000L, pi)
        }
    }

    override fun onDestroy() {
        serviceRunning = false
        client.disconnect()
        scope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun createChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_SERVICE,
                    getString(R.string.notify_channel_name),
                    NotificationManager.IMPORTANCE_LOW,
                ).apply { description = getString(R.string.notify_channel_desc) }
            )
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_MESSAGES, "Polaris 消息", NotificationManager.IMPORTANCE_DEFAULT)
            )
        }
    }

    private fun buildForegroundNotification(): Notification {
        val pending = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_SERVICE)
            .setContentTitle("Polaris")
            .setContentText("天权后台服务运行中")
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentIntent(pending)
            .setOngoing(true)
            .build()
    }

    private fun notifyMessage(title: String, body: String) {
        val manager = getSystemService(NotificationManager::class.java)
        val pending = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(this, CHANNEL_MESSAGES)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(title)
            .setContentText(body)
            .setContentIntent(pending)
            .setAutoCancel(true)
            .build()
        manager.notify((System.currentTimeMillis() % Int.MAX_VALUE).toInt(), notification)
    }

    companion object {
        private const val CHANNEL_SERVICE = "polaris_service"
        private const val CHANNEL_MESSAGES = "polaris_messages"
        private const val NOTIFICATION_ID = 41001
        private const val WATCHDOG_REQUEST_CODE = 41002

        @Volatile private var serviceRunning = false

        fun isRunning(): Boolean = serviceRunning

        fun start(context: Context) {
            val intent = Intent(context, NotifyService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, NotifyService::class.java))
        }
    }
}
