package dev.polaris.tianquan.notify

import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 通知监听（需用户在系统设置里开启「通知使用权」）：
 *   - 票务通知（12306 / 携程等）→ device_event(ticket_notification) → 天枢自动建行程提醒
 *   - 邮箱 App 通知 → device_event(email_notification) → 天枢检查新邮件
 *   - 支付通知（微信 / 支付宝 / 云闪付 / 银行 App）→ device_event(payment_notification) → 天枢自动记账
 *
 * 只监听白名单 App + 关键词过滤；与票务/邮件/支付无关的通知内容不保留、不上传。
 */
class DeviceEventNotificationListener : NotificationListenerService() {

    companion object {
        private const val PREFS = "polaris"
        private const val DEDUPE_WINDOW_MS = 6 * 3600_000L
        private const val SEEN_KEEP_MS = 24 * 3600_000L

        private val TICKET_APP_LABELS = mapOf(
            "com.MobileTicket" to "铁路12306",
            "com.tencent.mm" to "微信",
            "com.eg.android.AlipayGphone" to "支付宝",
            "ctrip.android.view" to "携程",
            "com.tongcheng.android" to "同程",
            "com.taobao.trip" to "飞猪",
            "com.Qunar" to "去哪儿",
            "com.yipiao" to "智行",
        )

        /** 邮箱类 App：任何新邮件通知都转发（不要求关键词） */
        private val MAIL_APP_LABELS = mapOf(
            "com.netease.mail" to "网易邮箱大师",
            "com.tencent.androidqqmail" to "QQ邮箱",
            "com.android.email" to "系统邮箱",
            "com.coloros.email" to "OPPO 邮件",
            "com.microsoft.office.outlook" to "Outlook",
            "com.google.android.gm" to "Gmail",
        )

        /** 支付类 App：支付通知 → 自动记账 */
        private val PAYMENT_APP_LABELS = mapOf(
            "com.tencent.mm" to "微信",
            "com.eg.android.AlipayGphone" to "支付宝",
            "com.unionpay" to "云闪付",
            "com.android.bankabc" to "中国农业银行",
            "com.icbc" to "中国工商银行",
            "com.icbc.android" to "中国工商银行",
            "com.chinamworld.main" to "中国建设银行",
            "cmb.pb" to "招商银行",
            "com.chinamworld.bocmbci" to "中国银行",
            "com.bankcomm.Bankcomm" to "交通银行",
            "com.yitong.mbank.psbc" to "中国邮政储蓄银行",
        )

        private val KEYWORDS_12306 = arrayOf("出票", "购票", "车票", "候补", "改签", "退票", "列车", "车次", "检票", "抢票", "订单")
        private val KEYWORDS_OTHER = arrayOf("12306", "铁路", "出票成功", "购票成功", "候补购票", "候补兑现", "车票订单", "列车车票")
        private val PAYMENT_KEYWORDS = arrayOf("支付", "付款", "收款", "到账", "消费", "交易", "扣款", "转账", "入账", "退款", "退货", "支出")

        @Volatile private var connected = false
        @Volatile private var lastConnectedAt = 0L
        @Volatile private var lastDisconnectedAt = 0L

        fun isConnected(): Boolean = connected

        /** 系统「通知使用权」里是否已勾选 Polaris */
        fun isEnabled(context: Context): Boolean {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                    if (manager != null && manager.isNotificationListenerAccessGranted(
                            ComponentName(context, DeviceEventNotificationListener::class.java)
                        )
                    ) return true
                }
            } catch (_: Exception) {
            }
            try {
                val flat = Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners")
                if (flat.isNullOrEmpty()) return false
                val pkg = context.packageName
                return flat.split(":").any { it.startsWith("$pkg/") }
            } catch (_: Exception) {
            }
            return false
        }

        private fun extractBody(extras: Bundle): String {
            val parts = ArrayList<String>()
            fun addPart(seq: CharSequence?) {
                val text = seq?.toString()?.trim().orEmpty()
                if (text.isNotEmpty() && !parts.contains(text)) parts.add(text)
            }
            addPart(extras.getCharSequence(Notification.EXTRA_TEXT))
            addPart(extras.getCharSequence(Notification.EXTRA_BIG_TEXT))
            addPart(extras.getCharSequence(Notification.EXTRA_SUB_TEXT))
            addPart(extras.getCharSequence(Notification.EXTRA_SUMMARY_TEXT))
            extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)?.forEach { addPart(it) }
            val sb = StringBuilder()
            for (part in parts) {
                if (sb.isNotEmpty()) sb.append('\n')
                sb.append(part)
            }
            if (sb.length > 1500) sb.setLength(1500)
            return sb.toString()
        }

        private fun looksLikeTicket(pkg: String, text: String): Boolean {
            if (text.isEmpty()) return false
            if (pkg == "com.MobileTicket") {
                if (KEYWORDS_12306.any { text.contains(it) }) return true
                return Regex("(?s).*\\b[GDCZTK]\\d{1,4}\\b.*").matches(text)
            }
            if (KEYWORDS_OTHER.any { text.contains(it) }) return true
            return text.contains("车票") && (text.contains("出票") || text.contains("购票") || text.contains("改签"))
        }

        /** 支付通知初筛：带金额 + 支付类词；微信还要求命中微信支付相关字样，避免普通聊天误报 */
        private fun looksLikePayment(pkg: String, text: String): Boolean {
            if (text.isEmpty()) return false
            if (!Regex("(?s).*(¥|￥|人民币|\\d+(?:\\.\\d{1,2})?\\s*元|\\d+\\.\\d{2}).*").matches(text)) return false
            if (PAYMENT_KEYWORDS.none { text.contains(it) }) return false
            if (pkg == "com.tencent.mm") {
                return text.contains("微信支付") || text.contains("支付凭证") || text.contains("收款到账")
                    || text.contains("支付成功") || text.contains("付款成功")
            }
            return true
        }

        private fun signatureOf(pkg: String, text: String): String {
            return try {
                val digest = MessageDigest.getInstance("SHA-256").digest("$pkg|$text".toByteArray(Charsets.UTF_8))
                val sb = StringBuilder()
                for (i in 0 until 8) sb.append(String.format("%02x", digest[i]))
                sb.toString()
            } catch (_: Exception) {
                Integer.toHexString("$pkg|$text".hashCode())
            }
        }

        /** 同一内容 6 小时内只转发一次（通知更新 / 重复推送不重复触发） */
        private fun isDuplicate(context: Context, signature: String): Boolean {
            return try {
                val sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                val seen = try {
                    JSONObject(sp.getString("listenerSeenEvents", "{}") ?: "{}")
                } catch (_: Exception) {
                    JSONObject()
                }
                val now = System.currentTimeMillis()
                val last = seen.optLong(signature, 0L)
                val next = JSONObject()
                val keys = seen.keys()
                while (keys.hasNext()) {
                    val key = keys.next()
                    val at = seen.optLong(key, 0L)
                    if (now - at < SEEN_KEEP_MS) next.put(key, at)
                }
                next.put(signature, now)
                sp.edit().putString("listenerSeenEvents", next.toString()).apply()
                last > 0 && now - last < DEDUPE_WINDOW_MS
            } catch (_: Exception) {
                false
            }
        }

        private fun timeText(ts: Long): String = try {
            SimpleDateFormat("MM-dd HH:mm:ss", Locale.getDefault()).format(Date(ts))
        } catch (_: Exception) {
            ""
        }

        private fun cutText(s: String?, max: Int): String {
            val v = (s ?: "").replace('\n', ' ').replace('\r', ' ').trim()
            return if (v.length > max) v.substring(0, max) + "…" else v
        }

        private fun recordDebug(
            ctx: Context,
            app: String,
            pkg: String,
            title: String,
            text: String,
            ongoing: Boolean,
            summary: Boolean,
            verdict: String,
        ) {
            synchronized(this) {
                try {
                    val sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    val arr = try {
                        JSONArray(sp.getString("notifDebug", "[]") ?: "[]")
                    } catch (_: Exception) {
                        JSONArray()
                    }
                    arr.put(
                        JSONObject()
                            .put("ts", System.currentTimeMillis())
                            .put("app", app)
                            .put("pkg", pkg)
                            .put("title", cutText(title, 60))
                            .put("text", cutText(text, 160))
                            .put("flags", listOf(if (ongoing) "ongoing" else "", if (summary) "summary" else "").filter { it.isNotEmpty() }.joinToString(" "))
                            .put("verdict", verdict)
                    )
                    while (arr.length() > 8) arr.remove(0)
                    sp.edit().putString("notifDebug", arr.toString()).apply()
                } catch (_: Exception) {
                }
            }
        }

        /** 供 android.app.status 输出：监听连接状态 + 待发队列 + 最近白名单通知处理结果 */
        fun getDebugSummary(ctx: Context): String {
            val sb = StringBuilder()
            sb.append("通知监听服务连接：").append(if (connected) "已连接" else "未连接")
            if (lastConnectedAt > 0) sb.append("（最近连接 ").append(timeText(lastConnectedAt)).append("）")
            if (lastDisconnectedAt > 0) sb.append("（最近断开 ").append(timeText(lastDisconnectedAt)).append("）")
            sb.append("\n")
            try {
                sb.append("待发事件队列：").append(DeviceEvents.pendingCount(ctx)).append(" 条\n")
                val sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                val arr = try {
                    JSONArray(sp.getString("notifDebug", "[]") ?: "[]")
                } catch (_: Exception) {
                    JSONArray()
                }
                if (arr.length() == 0) {
                    sb.append("最近白名单通知：无记录")
                } else {
                    sb.append("最近白名单通知（最新在前）：")
                    for (i in arr.length() - 1 downTo 0) {
                        val o = arr.optJSONObject(i) ?: continue
                        val flags = o.optString("flags", "")
                        sb.append("\n- ").append(timeText(o.optLong("ts", 0)))
                            .append(" [").append(o.optString("app", "")).append("] ")
                            .append(o.optString("verdict", ""))
                        if (flags.isNotEmpty()) sb.append("（").append(flags).append("）")
                        sb.append("：").append(o.optString("title", "")).append(" | ").append(o.optString("text", ""))
                    }
                }
            } catch (_: Exception) {
            }
            return sb.toString()
        }
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        connected = true
        lastConnectedAt = System.currentTimeMillis()
        try {
            DeviceEvents.flush(this)
        } catch (_: Exception) {
        }
    }

    override fun onListenerDisconnected() {
        connected = false
        lastDisconnectedAt = System.currentTimeMillis()
        try {
            requestRebind(ComponentName(this, DeviceEventNotificationListener::class.java))
        } catch (_: Exception) {
        }
        super.onListenerDisconnected()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        try {
            if (sbn == null) return
            val pkg = sbn.packageName
            val ticketApp = TICKET_APP_LABELS[pkg]
            val mailApp = MAIL_APP_LABELS[pkg]
            val paymentApp = PAYMENT_APP_LABELS[pkg]
            if (ticketApp == null && mailApp == null && paymentApp == null) return
            val appLabel = mailApp ?: ticketApp ?: paymentApp ?: pkg

            val n = sbn.notification ?: return
            val extras = n.extras ?: return
            val ongoing = (n.flags and Notification.FLAG_ONGOING_EVENT) != 0
            val summaryFlag = (n.flags and Notification.FLAG_GROUP_SUMMARY) != 0

            val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
            val body = extractBody(extras)
            val full = "$title\n$body".trim()

            if (ongoing) {
                recordDebug(this, appLabel, pkg, title, body, true, summaryFlag, "skip:ongoing")
                return
            }
            if (full.isEmpty()) {
                recordDebug(this, appLabel, pkg, title, body, false, summaryFlag, "skip:empty")
                return
            }
            // 票务只认单条通知；支付/邮件允许汇总通知通过严格关键词过滤（有些 App 只有一条汇总通知）
            if (mailApp == null && paymentApp == null && summaryFlag) {
                recordDebug(this, appLabel, pkg, title, body, false, true, "skip:summary")
                return
            }

            var kind: String? = null
            if (mailApp != null) {
                kind = "email_notification"
            } else if (ticketApp != null && looksLikeTicket(pkg, full)) {
                kind = "ticket_notification"
            }
            if (kind == null && paymentApp != null && looksLikePayment(pkg, full)) {
                kind = "payment_notification"
            }
            if (kind == null) {
                recordDebug(this, appLabel, pkg, title, body, false, summaryFlag, "filtered")
                return
            }

            val signature = signatureOf(pkg, full)
            if (isDuplicate(this, signature)) {
                recordDebug(this, appLabel, pkg, title, body, false, summaryFlag, "dup")
                return
            }

            val now = System.currentTimeMillis()
            val event = JSONObject()
                .put("id", "evt_${now}_${signature.substring(0, 8)}")
                .put("kind", kind)
                .put("package", pkg)
                .put("app", appLabel)
                .put("title", if (title.length > 120) title.substring(0, 120) else title)
                .put("text", if (body.isEmpty()) title else body)
                .put("at", now)

            recordDebug(this, appLabel, pkg, title, body, false, summaryFlag, "accepted:$kind")
            DeviceEvents.queue(this, event)
        } catch (_: Exception) {
        }
    }
}
