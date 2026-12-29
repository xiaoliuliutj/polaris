package dev.polaris.tianquan.data

import org.json.JSONArray
import org.json.JSONObject

/** 消息附件（v1 session/current 的 user.attachments） */
data class MessageAttachment(
    val id: String,
    val mediaId: String,
    val fileName: String,
    val mime: String,
    val size: Long,
    val kind: String,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("mediaId", mediaId)
        put("fileName", fileName)
        put("mime", mime)
        put("size", size)
        put("kind", kind)
    }

    companion object {
        fun fromJson(obj: JSONObject): MessageAttachment {
            val id = obj.optString("id").ifBlank { obj.optString("mediaId") }
            return MessageAttachment(
                id = id,
                mediaId = obj.optString("mediaId").ifBlank { id },
                fileName = obj.optString("fileName").ifBlank { "附件" },
                mime = obj.optString("mime"),
                size = obj.optLong("size"),
                kind = obj.optString("kind").ifBlank { "file" },
            )
        }

        fun listFromJson(arr: JSONArray?): List<MessageAttachment> {
            if (arr == null) return emptyList()
            val out = mutableListOf<MessageAttachment>()
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                out.add(fromJson(obj))
            }
            return out
        }
    }
}

data class ChatMessage(
    val id: String,
    var seq: Int = 0,
    val role: String,
    var text: String,
    val ts: Long = System.currentTimeMillis(),
    var tag: String = "",
    var cronSummary: String = "",
    var attachments: List<MessageAttachment> = emptyList(),
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("seq", seq)
        put("role", role)
        put("text", text)
        put("ts", ts)
        put("tag", tag)
        put("cronSummary", cronSummary)
        if (attachments.isNotEmpty()) {
            val arr = JSONArray()
            attachments.forEach { arr.put(it.toJson()) }
            put("attachments", arr)
        }
    }

    companion object {
        fun fromJson(obj: JSONObject): ChatMessage = ChatMessage(
            id = obj.optString("id"),
            seq = obj.optInt("seq"),
            role = obj.optString("role", "assistant"),
            text = obj.optString("text"),
            ts = obj.optLong("ts", System.currentTimeMillis()),
            tag = obj.optString("tag", ""),
            cronSummary = obj.optString("cronSummary", ""),
            attachments = MessageAttachment.listFromJson(obj.optJSONArray("attachments")),
        )

        fun listToJson(items: List<ChatMessage>): String {
            val arr = JSONArray()
            items.forEach { arr.put(it.toJson()) }
            return arr.toString()
        }

        fun listFromJson(raw: String): MutableList<ChatMessage> {
            val out = mutableListOf<ChatMessage>()
            runCatching {
                val arr = JSONArray(raw)
                for (i in 0 until arr.length()) out.add(fromJson(arr.getJSONObject(i)))
            }
            return out
        }
    }
}
