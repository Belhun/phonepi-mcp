package dev.phonepi.companion.audit

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

private val json = Json { ignoreUnknownKeys = true }

private val SENSITIVE_KEY = Regex(
    "token|secret|password|passwd|authorization|api[_-]?key|ws[_-]?token|imageData|binary|blob",
    RegexOption.IGNORE_CASE,
)

private val SENSITIVE_VALUE_KEYS = setOf(
    "text",
    "message",
    "body",
    "content",
    "note",
)

/** Strip secrets and clip bulky fields before an event is stored or synced. */
object AuditRedactor {
    const val MAX_STRING = 240

    fun redactJson(raw: String): String {
        val parsed = runCatching { json.parseToJsonElement(raw) }.getOrNull() ?: return clip(raw)
        return redactElement(parsed).toString()
    }

    fun redactObject(obj: JsonObject): JsonObject =
        redactElement(obj) as? JsonObject ?: buildJsonObject { }

    fun redactParams(params: JsonObject): JsonObject = redactObject(params)

    fun clip(value: String, max: Int = MAX_STRING): String =
        if (value.length <= max) value else value.take(max) + "…"

    private fun redactElement(element: JsonElement, key: String? = null): JsonElement {
        if (key != null && SENSITIVE_KEY.containsMatchIn(key)) {
            return JsonPrimitive("[redacted]")
        }
        return when (element) {
            is JsonObject -> JsonObject(element.mapValues { (childKey, child) ->
                redactElement(child, childKey)
            })
            is JsonArray -> JsonArray(element.map { redactElement(it) })
            is JsonPrimitive -> {
                if (!element.isString) return element
                val text = element.content
                if (key != null && key.lowercase() in SENSITIVE_VALUE_KEYS) {
                    JsonPrimitive(clip(text, 80))
                } else {
                    JsonPrimitive(clip(text))
                }
            }
            JsonNull -> JsonNull
        }
    }
}
