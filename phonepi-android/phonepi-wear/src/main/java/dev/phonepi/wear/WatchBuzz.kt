package dev.phonepi.wear

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Silent buzz the phone sends on [WearPaths.VIBRATE].
 * Keep in sync with the phone WatchBuzz.kt and server/src/watch-buzz.ts.
 * Raw timings are rejected. This object never reads a PhonePi token.
 */
data class WatchBuzz(
    val pattern: String,
    val intensity: String,
    val title: String,
    val body: String,
)

sealed class WatchBuzzParse {
    data class Ok(val buzz: WatchBuzz) : WatchBuzzParse()
    data class Err(val message: String) : WatchBuzzParse()
}

data class HapticWave(
    val timings: LongArray,
    val amplitudes: IntArray,
    val repeat: Int,
)

data class BuzzDelivery(
    val haptic: Boolean,
    val card: Boolean,
    val cardVibrates: Boolean,
    val sound: Boolean,
)

object WatchBuzzProtocol {
    const val TITLE_MAX = 80
    const val BODY_MAX = 240
    const val DEFAULT_TITLE = "Grok Bot"
    const val DEFAULT_BODY = "Hey, look at your watch"
    const val MAX_PAYLOAD_CHARS = 2048

    private val json = Json { ignoreUnknownKeys = false }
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

    fun parsePayload(utf8: String): WatchBuzzParse {
        if (utf8.length > MAX_PAYLOAD_CHARS) {
            return WatchBuzzParse.Err("buzz payload is too large")
        }
        if (utf8.isBlank()) return parse(JsonObject(emptyMap()))
        val element = runCatching { json.parseToJsonElement(utf8) }.getOrNull()
            ?: return WatchBuzzParse.Err("buzz payload must be a JSON object")
        val obj = element as? JsonObject
            ?: return WatchBuzzParse.Err("buzz payload must be a JSON object")
        return parse(obj)
    }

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

    fun wave(pattern: String, intensity: String): HapticWave {
        val amp = when (intensity) {
            "low" -> 80
            "high" -> 255
            else -> 160
        }
        val timings = when (pattern) {
            "short" -> longArrayOf(0, 90)
            "long" -> longArrayOf(0, 400)
            else -> longArrayOf(0, 150, 120, 150)
        }
        val amplitudes = IntArray(timings.size) { index -> if (index % 2 == 0) 0 else amp }
        return HapticWave(timings, amplitudes, repeat = -1)
    }

    /** Visual card plus a separate haptic. The card vibrates only if the vibrator API is missing. */
    fun delivery(hasVibrator: Boolean, canNotify: Boolean): BuzzDelivery {
        if (hasVibrator) {
            return BuzzDelivery(haptic = true, card = canNotify, cardVibrates = false, sound = false)
        }
        if (canNotify) {
            return BuzzDelivery(haptic = false, card = true, cardVibrates = true, sound = false)
        }
        return BuzzDelivery(haptic = false, card = false, cardVibrates = false, sound = false)
    }

    private fun parseMap(raw: Map<String, String?>): WatchBuzzParse {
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
        return WatchBuzzParse.Ok(
            WatchBuzz(
                pattern = pattern,
                intensity = intensity,
                title = (title as TextRead.Value).text ?: DEFAULT_TITLE,
                body = (body as TextRead.Value).text
                    ?: (label as TextRead.Value).text
                    ?: DEFAULT_BODY,
            ),
        )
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
        if (text.length > max) return TextRead.Bad("$field must be at most $max characters")
        if (text.any { it.code < 32 || it.code == 127 }) {
            return TextRead.Bad("$field must not contain control characters")
        }
        if (link.containsMatchIn(text)) return TextRead.Bad("text must not contain links")
        if (credential.containsMatchIn(text)) return TextRead.Bad("text must not ask for credentials")
        return TextRead.Value(text)
    }
}
