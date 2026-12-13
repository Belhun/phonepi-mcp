package dev.phonepi.companion.wear

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Silent watch buzz contract. Keep in sync with server/src/watch-buzz.ts
 * and phonepi-wear WatchBuzz.kt. The payload never carries a token, a sound
 * flag, or raw vibration timings.
 */
data class WatchBuzz(
    val pattern: String,
    val intensity: String,
    val title: String,
    val body: String,
) {
    fun encode(): ByteArray = buildJsonObject {
        put("pattern", pattern)
        put("intensity", intensity)
        put("title", title)
        put("body", body)
    }.toString().toByteArray(Charsets.UTF_8)
}

sealed class WatchBuzzParse {
    data class Ok(val buzz: WatchBuzz) : WatchBuzzParse()
    data class Err(val message: String) : WatchBuzzParse()
}

data class WatchNodeRef(val id: String, val nearby: Boolean)

sealed class WatchTarget {
    data class Ready(val nodeIds: List<String>) : WatchTarget()
    data class Unavailable(val message: String) : WatchTarget()
}

sealed class WatchBuzzSendResult {
    data class Sent(val nodes: Int, val pattern: String, val intensity: String) : WatchBuzzSendResult()
    data class Failed(val message: String) : WatchBuzzSendResult()
}

object WatchBuzzProtocol {
    const val PATH = "/phonewatch/vibrate"
    const val COMMAND = "watch_vibrate"
    const val TITLE_MAX = 80
    const val BODY_MAX = 240
    const val DEFAULT_TITLE = "Grok Bot"
    const val DEFAULT_BODY = "Hey, look at your watch"
    const val NO_WATCH =
        "No watch is connected. Pair the Pixel Watch and keep Bluetooth on."
    const val NOT_INSTALLED =
        "The watch is connected, but PhoneWatch is not installed on it."

    private val patternAliases = mapOf(
        "double" to "double_pulse",
        "double_pulse" to "double_pulse",
        "double-pulse" to "double_pulse",
        "short" to "short",
        "long" to "long",
    )
    private val intensities = setOf("low", "medium", "high")
    private val allowed = setOf("pattern", "intensity", "label", "title", "body")
    private val secretKey = Regex(
        "token|password|secret|authorization|authkey|credential|cookie",
        RegexOption.IGNORE_CASE,
    )
    private val link = Regex(
        """https?://|www\.|\bbit\.ly\b|\btinyurl\b|\bgoo\.gl\b""",
        RegexOption.IGNORE_CASE,
    )
    private val credential = Regex(
        """\b(password|passwd|passcode|pin\b|api[_\s-]?key|secret|token|credential|ssn|social security)\b""",
        RegexOption.IGNORE_CASE,
    )

    fun parse(params: JsonObject): WatchBuzzParse {
        val keys = keyError(params.keys)
        if (keys != null) return WatchBuzzParse.Err(keys)
        val raw = LinkedHashMap<String, String?>()
        for ((key, value) in params) {
            if (value is JsonNull) {
                raw[key] = null
                continue
            }
            if (value !is JsonPrimitive || !value.isString) {
                val message = when (key) {
                    "pattern" -> "pattern must be double_pulse, short, or long"
                    "intensity" -> "intensity must be low, medium, or high"
                    else -> "$key must be a string"
                }
                return WatchBuzzParse.Err(message)
            }
            raw[key] = value.content
        }
        return parseMap(raw)
    }

    fun parseMap(raw: Map<String, String?>): WatchBuzzParse {
        val keys = keyError(raw.keys)
        if (keys != null) return WatchBuzzParse.Err(keys)
        val pattern = readChoice(raw["pattern"], "double_pulse") { patternAliases[it] }
            ?: return WatchBuzzParse.Err("pattern must be double_pulse, short, or long")
        val intensity = readChoice(raw["intensity"], "medium") { name ->
            name.takeIf { it in intensities }
        } ?: return WatchBuzzParse.Err("intensity must be low, medium, or high")
        val title = readText(raw["title"], TITLE_MAX, "title")
        if (title is TextRead.Bad) return WatchBuzzParse.Err(title.message)
        val body = readText(raw["body"], BODY_MAX, "body")
        if (body is TextRead.Bad) return WatchBuzzParse.Err(body.message)
        val label = readText(raw["label"], BODY_MAX, "label")
        if (label is TextRead.Bad) return WatchBuzzParse.Err(label.message)
        val titleText = (title as TextRead.Value).text ?: DEFAULT_TITLE
        val bodyText = (body as TextRead.Value).text
            ?: (label as TextRead.Value).text
            ?: DEFAULT_BODY
        return WatchBuzzParse.Ok(
            WatchBuzz(
                pattern = pattern,
                intensity = intensity,
                title = titleText,
                body = bodyText,
            ),
        )
    }

    fun select(connected: List<WatchNodeRef>, capableIds: Set<String>): WatchTarget {
        if (connected.isEmpty()) return WatchTarget.Unavailable(NO_WATCH)
        val linked = connected.filter { it.id in capableIds }
        if (linked.isEmpty()) return WatchTarget.Unavailable(NOT_INSTALLED)
        val nearby = linked.filter { it.nearby }
        val chosen = (if (nearby.isNotEmpty()) nearby else linked)
            .map { it.id }
            .distinct()
            .sorted()
        return WatchTarget.Ready(chosen)
    }

    private fun keyError(keys: Set<String>): String? {
        for (key in keys) {
            if (secretKey.containsMatchIn(key)) {
                return "arguments must not include a secret field"
            }
            if (key !in allowed) {
                val shown = key.replace(Regex("[^\\w.-]"), "").take(40).ifEmpty { "invalid" }
                return "unknown argument: $shown"
            }
        }
        return null
    }

    private fun readChoice(
        value: String?,
        fallback: String,
        map: (String) -> String?,
    ): String? {
        if (value.isNullOrBlank()) return fallback
        return map(value.trim().lowercase())
    }

    private sealed class TextRead {
        data class Value(val text: String?) : TextRead()
        data class Bad(val message: String) : TextRead()
    }

    private fun readText(value: String?, max: Int, field: String): TextRead {
        if (value == null) return TextRead.Value(null)
        val text = value.trim().replace(Regex("\\s+"), " ")
        if (text.isEmpty()) return TextRead.Value(null)
        if (text.length > max) {
            return TextRead.Bad("$field must be at most $max characters")
        }
        if (text.any { it.code < 32 || it.code == 127 }) {
            return TextRead.Bad("$field must not contain control characters")
        }
        if (link.containsMatchIn(text)) {
            return TextRead.Bad("text must not contain links")
        }
        if (credential.containsMatchIn(text)) {
            return TextRead.Bad("text must not ask for credentials")
        }
        return TextRead.Value(text)
    }
}
