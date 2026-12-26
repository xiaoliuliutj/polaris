package dev.polaris.tianquan.native

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.content.FileProvider
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * 天权 App 自更新：下载 APK → 校验 sha256 → 拉起系统安装界面（FileProvider 授权）。
 * - 前台（设置页）：下载校验后直接 startActivity 系统安装器
 * - 后台（android.app.update 设备工具）：下载校验后发通知，点通知拉起安装器（避免后台启动 Activity 被拦截）
 */
object AppUpdater {
    private const val CHANNEL_UPDATES = "polaris_updates"
    private const val UPDATE_NOTIFICATION_ID = 42101
    private const val UPDATE_PENDING_REQUEST = 42100

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(120, TimeUnit.SECONDS)
        .build()

    /** 是否已允许「安装未知应用」 */
    fun canInstallPackages(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context.packageManager.canRequestPackageInstalls()

    fun openInstallPermissionSettings(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            runCatching {
                context.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
        }
    }

    /** 下载 APK 并校验 sha256（阻塞调用，放到 IO 线程）；校验失败删除文件并抛错 */
    fun download(context: Context, url: String, expectedSha256: String, fileName: String, onProgress: (Int) -> Unit = {}): File {
        val sha = expectedSha256.trim()
        if (sha.isBlank()) error("缺少 sha256 校验值，拒绝安装")
        val safeName = fileName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "polaris-update.apk" }
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        val target = File(dir, safeName)
        val request = Request.Builder().url(url).build()
        client.newCall(request).execute().use { resp ->
            if (!resp.isSuccessful) error("下载失败（HTTP ${resp.code}）")
            val body = resp.body ?: error("下载失败：空响应")
            val total = body.contentLength()
            val digest = MessageDigest.getInstance("SHA-256")
            var read = 0L
            body.byteStream().use { input ->
                target.outputStream().use { output ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        output.write(buf, 0, n)
                        digest.update(buf, 0, n)
                        read += n
                        if (total > 0) onProgress(((read * 100) / total).toInt().coerceIn(0, 100))
                    }
                }
            }
            val actual = digest.digest().joinToString("") { "%02x".format(it) }
            if (!actual.equals(sha, ignoreCase = true)) {
                target.delete()
                error("安装包校验失败（sha256 不一致）")
            }
            return target
        }
    }

    /** 系统安装器 Intent（FileProvider content:// + 临时读权限） */
    fun installIntent(context: Context, apk: File): Intent {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apk)
        return Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }

    /** 后台设备工具路径：下载 → 校验 → 发通知，点通知拉起系统安装器；返回给服务端的结果 */
    fun downloadAndNotify(context: Context, url: String, expectedSha256: String, fileName: String, version: String = ""): JSONObject {
        val file = download(context, url, expectedSha256, fileName)
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_UPDATES, "Polaris 更新", NotificationManager.IMPORTANCE_DEFAULT),
            )
        }
        val pending = PendingIntent.getActivity(
            context,
            UPDATE_PENDING_REQUEST,
            installIntent(context, file),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_UPDATES)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle("Polaris 新版本已下载")
            .setContentText(if (version.isBlank()) "点此安装" else "v$version · 点此安装")
            .setContentIntent(pending)
            .setAutoCancel(true)
            .build()
        manager.notify(UPDATE_NOTIFICATION_ID, notification)
        val needsPermission = !canInstallPackages(context)
        if (needsPermission) openInstallPermissionSettings(context)
        return JSONObject()
            .put("status", "downloaded")
            .put("version", version)
            .put("size", file.length())
            .put("sha256Verified", true)
            .put("needsInstallPermission", needsPermission)
    }
}
