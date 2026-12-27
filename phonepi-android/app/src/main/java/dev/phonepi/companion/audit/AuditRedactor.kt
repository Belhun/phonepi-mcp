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

private val CREDENTIAL_PATTERNS = listOf(
    Regex("""(?i)(bearer\s+)[A-Za-z0-9._\-+=/]+"""),
    Regex("""(?i)(authorization\s*[:=]\s*).+"""),
    Regex("""(?i)([?&](?:token|access_token|ws_token|api[_-]?key|password)=)[^&\s]+"""),
)

/** Strip secrets and clip bulky fields before an event is stored or synced. */
object AuditRedactor {
    const val MAX_STRING = 240

    fun redactJson(raw: String): String {
        val parsed = runCatching { json.parseToJsonElement(raw) }.getOrNull() ?: return scrubAndClip(raw)
        return redactElement(parsed).toString()
    }

    fun redactObject(obj: JsonObject): JsonObject =
        redactElement(obj) as? JsonObject ?: buildJsonObject { }

    fun redactParams(params: JsonObject): JsonObject = redactObject(params)

    fun clip(value: String, max: Int = MAX_STRING): String =
        if (value.length <= max) value else value.take(max) + "…"

    fun scrubAndClip(value: String, max: Int = MAX_STRING): String =
        clip(scrubCredentials(value), max)

    fun scrubCredentials(value: String): String {
        var next = value
        for (pattern in CREDENTIAL_PATTERNS) {
            next = pattern.replace(next) { match ->
                val prefix = match.groups[1]?.value ?: ""
                "$prefix[redacted]"
            }
        }
        return next
    }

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
                if (text.startsWith("data:") && text.contains(";base64,")) {
                    return JsonPrimitive("[binary]")
                }
                val max = if (key != null && key.lowercase() in SENSITIVE_VALUE_KEYS) 80 else MAX_STRING
                JsonPrimitive(scrubAndClip(text, max))
            }
            JsonNull -> JsonNull
        }
    }
}
