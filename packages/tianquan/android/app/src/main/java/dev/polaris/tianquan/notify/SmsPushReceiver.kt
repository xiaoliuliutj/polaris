package dev.polaris.tianquan.notify

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony
import android.telephony.SmsMessage
import org.json.JSONObject
import kotlin.math.abs

/**
 * 短信到达广播：新短信实时以 device_event(sms_received) 转发给天枢（自动记账等）。
 * 只读转发，不拦截、不修改短信。需要授予「接收短信」权限。
 */
class SmsPushReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
        if (context == null || intent == null) return
        try {
            if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
            val messages = Telephony.Sms.Intents.getMessagesFromIntent(intent) ?: return
            if (messages.isEmpty()) return

            var sender = ""
            val body = StringBuilder()
            for (msg: SmsMessage? in messages) {
                if (msg == null) continue
                val address = msg.originatingAddress
                if (!address.isNullOrEmpty()) sender = address
                val part = msg.messageBody
                if (part != null) body.append(part)
            }
            val text = body.toString().trim()
            if (text.isEmpty()) return

            val now = System.currentTimeMillis()
            val hash = abs((sender + "|" + text).hashCode() % 100000)
            val event = JSONObject()
                .put("id", "evt_${now}_sms$hash")
                .put("kind", "sms_received")
                .put("package", "sms")
                .put("app", "短信")
                .put("title", sender)
                .put("text", if (text.length > 1500) text.substring(0, 1500) else text)
                .put("at", now)

            DeviceEvents.queue(context, event)
        } catch (_: Exception) {
        }
    }
}
