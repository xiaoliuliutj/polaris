package dev.polaris.tianquan.native

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.LocationManager
import android.os.Build
import android.provider.AlarmClock
import android.provider.Telephony
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import dev.polaris.tianquan.MainActivity
import dev.polaris.tianquan.notify.DeviceEventNotificationListener
import dev.polaris.tianquan.notify.DeviceEvents
import dev.polaris.tianquan.notify.NotifyService
import org.json.JSONArray
import org.json.JSONObject

/**
 * 天权原生能力：定位 / 短信 / 闹钟 / 通知。
 * 权限检查在这里做；UI 负责申请权限。
 */
class NativeTools(private val context: Context) {

    fun hasLocationPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    fun hasSmsPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED

    fun hasReceiveSmsPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED

    fun location(fresh: Boolean): JSONObject {
        if (!hasLocationPermission()) error("LOCATION_PERMISSION_DENIED")
        val manager = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
        val providers = listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
        var best: android.location.Location? = null
        for (provider in providers) {
            if (!manager.isProviderEnabled(provider)) continue
            val location = try { manager.getLastKnownLocation(provider) } catch (_: SecurityException) { null }
            if (location != null && (best == null || location.time > best!!.time)) best = location
        }
        val loc = best ?: error("NO_LOCATION")
        return JSONObject()
            .put("lat", loc.latitude)
            .put("lon", loc.longitude)
            .put("accuracy", if (loc.hasAccuracy()) loc.accuracy else JSONObject.NULL)
            .put("provider", loc.provider ?: "")
            .put("ageSec", ((System.currentTimeMillis() - loc.time) / 1000).coerceAtLeast(0))
            .put("fresh", fresh)
    }

    fun listSms(limit: Int, folder: String): JSONObject {
        if (!hasSmsPermission()) error("SMS_PERMISSION_DENIED")
        val uri = when (folder) {
            "sent" -> Telephony.Sms.Sent.CONTENT_URI
            "all" -> Telephony.Sms.CONTENT_URI
            else -> Telephony.Sms.Inbox.CONTENT_URI
        }
        val rows = JSONArray()
        context.contentResolver.query(
            uri,
            arrayOf(Telephony.Sms._ID, Telephony.Sms.ADDRESS, Telephony.Sms.BODY, Telephony.Sms.DATE),
            null,
            null,
            "${Telephony.Sms.DATE} DESC LIMIT ${limit.coerceIn(1, 50)}",
        )?.use { cursor ->
            while (cursor.moveToNext()) {
                rows.put(JSONObject()
                    .put("id", cursor.getLong(0))
                    .put("address", cursor.getString(1) ?: "")
                    .put("body", cursor.getString(2) ?: "")
                    .put("date", cursor.getLong(3)))
            }
        }
        return JSONObject().put("items", rows)
    }

    fun searchSms(keyword: String, limit: Int): JSONObject {
        if (!hasSmsPermission()) error("SMS_PERMISSION_DENIED")
        val rows = JSONArray()
        val like = "%$keyword%"
        context.contentResolver.query(
            Telephony.Sms.CONTENT_URI,
            arrayOf(Telephony.Sms._ID, Telephony.Sms.ADDRESS, Telephony.Sms.BODY, Telephony.Sms.DATE),
            "${Telephony.Sms.ADDRESS} LIKE ? OR ${Telephony.Sms.BODY} LIKE ?",
            arrayOf(like, like),
            "${Telephony.Sms.DATE} DESC LIMIT ${limit.coerceIn(1, 50)}",
        )?.use { cursor ->
            while (cursor.moveToNext()) {
                rows.put(JSONObject()
                    .put("id", cursor.getLong(0))
                    .put("address", cursor.getString(1) ?: "")
                    .put("body", cursor.getString(2) ?: "")
                    .put("date", cursor.getLong(3)))
            }
        }
        return JSONObject().put("items", rows)
    }

    fun readSms(id: Long): JSONObject {
        if (!hasSmsPermission()) error("SMS_PERMISSION_DENIED")
        context.contentResolver.query(
            Telephony.Sms.CONTENT_URI,
            arrayOf(Telephony.Sms._ID, Telephony.Sms.ADDRESS, Telephony.Sms.BODY, Telephony.Sms.DATE),
            "${Telephony.Sms._ID}=?",
            arrayOf(id.toString()),
            null,
        )?.use { cursor ->
            if (cursor.moveToFirst()) {
                return JSONObject()
                    .put("id", cursor.getLong(0))
                    .put("address", cursor.getString(1) ?: "")
                    .put("body", cursor.getString(2) ?: "")
                    .put("date", cursor.getLong(3))
            }
        }
        error("SMS_NOT_FOUND")
    }

    fun setAlarm(hour: Int, minute: Int, label: String, vibrate: Boolean): JSONObject {
        val intent = Intent(AlarmClock.ACTION_SET_ALARM).apply {
            putExtra(AlarmClock.EXTRA_HOUR, hour)
            putExtra(AlarmClock.EXTRA_MINUTES, minute)
            putExtra(AlarmClock.EXTRA_MESSAGE, label)
            putExtra(AlarmClock.EXTRA_VIBRATE, vibrate)
            putExtra(AlarmClock.EXTRA_SKIP_UI, true)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
        return JSONObject().put("ok", true).put("hour", hour).put("minute", minute)
    }

    fun notify(title: String, body: String): JSONObject {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channelId = "polaris_messages"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(channelId, "Polaris 消息", NotificationManager.IMPORTANCE_DEFAULT)
            )
        }
        val pending = PendingIntent.getActivity(
            context,
            0,
            Intent(context, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(title.ifBlank { "Polaris" })
            .setContentText(body)
            .setContentIntent(pending)
            .setAutoCancel(true)
            .build()
        manager.notify((System.currentTimeMillis() % Int.MAX_VALUE).toInt(), notification)
        return JSONObject().put("ok", true)
    }

    /** App 版本 + 权限 + 通知监听/后台服务状态（android_app_status / android.app.status） */
    fun appStatus(): JSONObject {
        val pkgInfo = try {
            context.packageManager.getPackageInfo(context.packageName, 0)
        } catch (_: Exception) {
            null
        }
        val versionName = pkgInfo?.versionName ?: ""
        val versionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            pkgInfo?.longVersionCode ?: 0L
        } else {
            @Suppress("DEPRECATION")
            (pkgInfo?.versionCode?.toLong() ?: 0L)
        }
        val postNotifications = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
        return JSONObject()
            .put("versionName", versionName)
            .put("versionCode", versionCode)
            .put("sdkInt", Build.VERSION.SDK_INT)
            .put("notificationListenerAccess", DeviceEventNotificationListener.isEnabled(context))
            .put("notificationListenerConnected", DeviceEventNotificationListener.isConnected())
            .put("readSmsPermission", hasSmsPermission())
            .put("receiveSmsPermission", hasReceiveSmsPermission())
            .put("locationPermission", hasLocationPermission())
            .put("postNotificationPermission", postNotifications)
            .put("serviceRunning", NotifyService.isRunning())
            .put("pendingDeviceEvents", DeviceEvents.pendingCount(context))
            .put("notificationListener", DeviceEventNotificationListener.getDebugSummary(context))
    }
}
