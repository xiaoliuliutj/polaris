package dev.polaris.tianquan

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/** 天权作为执行设备被调用的「定位 / 短信」能力缺权限时的引导与状态判断 */
object PermissionHelper {
    const val EXTRA_PERMISSION_REQUEST = "polaris_permission_request"
    const val REQ_LOCATION = "location"
    const val REQ_SMS = "sms"
    private const val CHANNEL_ID = "polaris_permission"
    private const val NOTIFICATION_BASE = 9300

    fun hasLocation(context: Context): Boolean {
        val fine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val coarse = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        return fine || coarse
    }

    fun hasSms(context: Context): Boolean {
        val read = ContextCompat.checkSelfPermission(context, Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED
        val receive = ContextCompat.checkSelfPermission(context, Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED
        return read && receive
    }

    /** 缺权限时调用：App 在前台就直接弹系统授权；在后台就发通知，点通知进 App 再弹 */
    fun request(context: Context, kind: String) {
        val app = context.applicationContext as? PolarisApplication
        val activity = app?.foregroundActivity
        if (activity != null) {
            activity.requestPolarisPermissions(kind)
            return
        }
        postNotification(context, kind)
    }

    private fun postNotification(context: Context, kind: String) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Polaris 权限请求", NotificationManager.IMPORTANCE_HIGH)
            )
        }
        val label = if (kind == REQ_LOCATION) "定位" else "短信"
        val intent = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            putExtra(EXTRA_PERMISSION_REQUEST, kind)
        }
        val pending = PendingIntent.getActivity(
            context,
            NOTIFICATION_BASE + kind.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle("Polaris 想使用$label")
            .setContentText("点这里给天权 App 授予${label}权限")
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build()
        try {
            manager.notify(NOTIFICATION_BASE + (kind.hashCode() and 0xffff), notification)
        } catch (_: Exception) {}
    }
}
