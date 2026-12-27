package dev.phonepi.companion.audit

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import java.util.UUID

private val auditJson = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
}

/**
 * One structured audit row. Field names match the JSONL / WebSocket payload
 * so phone, UI, and server share the same schema.
 */
@Serializable
data class AuditEvent(
    val id: String = UUID.randomUUID().toString(),
    val timestampMs: Long = System.currentTimeMillis(),
    val category: String,
    val action: String,
    val source: String,
    val stream: String? = null,
    val oldValue: String? = null,
    val newValue: String? = null,
    val detailsJson: String = "{}",
    val foregroundApp: String? = null,
    val syncedToServer: Boolean = false,
) {
    fun toJsonObject(): JsonObject =
        auditJson.encodeToJsonElement(serializer(), this) as JsonObject

    fun toJsonLine(): String = auditJson.encodeToString(serializer(), this)

    companion object {
        fun fromJsonLine(line: String): AuditEvent? =
            runCatching { auditJson.decodeFromString(serializer(), line) }.getOrNull()
    }
}

data class AuditQuery(
    val sinceMs: Long? = null,
    val category: String? = null,
    val source: String? = null,
    val limit: Int = DEFAULT_LIMIT,
) {
    fun clamped(): AuditQuery = copy(
        category = category?.trim()?.takeIf { it.isNotEmpty() },
        source = source?.trim()?.takeIf { it.isNotEmpty() },
        limit = limit.coerceIn(1, MAX_LIMIT),
    )

    companion object {
        const val DEFAULT_LIMIT = 50
        const val MAX_LIMIT = 200
    }
}

fun List<AuditEvent>.applyQuery(query: AuditQuery): List<AuditEvent> {
    val q = query.clamped()
    return asSequence()
        .filter { q.sinceMs == null || it.timestampMs >= q.sinceMs }
        .filter { q.category == null || it.category == q.category }
        .filter { q.source == null || it.source == q.source }
        .sortedByDescending { it.timestampMs }
        .take(q.limit)
        .toList()
}
