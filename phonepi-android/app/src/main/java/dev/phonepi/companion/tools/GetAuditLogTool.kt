package dev.phonepi.companion.tools

import dev.phonepi.companion.audit.AuditQuery
import dev.phonepi.companion.audit.SystemAuditManager
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.math.ceil

/** Read-only query over the on-device audit trail. */
class GetAuditLogTool : ToolHandler {
    override val name = "get_audit_log"

    override suspend fun handle(params: JsonObject): JsonObject {
        val query = AuditQuery(
            sinceMs = params.optionalLong("since")
                ?: params["since"]?.jsonPrimitive?.doubleOrNull?.let { ceil(it).toLong() },
            category = params.optionalString("category"),
            source = params.optionalString("source"),
            limit = params.requireInt("limit") ?: AuditQuery.DEFAULT_LIMIT,
        ).clamped()
        val events = SystemAuditManager.query(query)
        return success {
            put("count", events.size)
            put("limit", query.limit)
            put("events", JsonArray(events.map { it.toJsonObject() }))
        }
    }
}
