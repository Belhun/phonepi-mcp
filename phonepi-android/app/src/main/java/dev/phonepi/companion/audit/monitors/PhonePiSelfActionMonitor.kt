package dev.phonepi.companion.audit.monitors

import android.content.Context
import dev.phonepi.companion.audit.AuditCategory
import dev.phonepi.companion.audit.AuditEvent
import dev.phonepi.companion.audit.AuditMonitor
import dev.phonepi.companion.audit.AuditMonitorId
import dev.phonepi.companion.audit.AuditRedactor
import dev.phonepi.companion.audit.AuditSource
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Records PhonePi's own work into the same audit stream: remote tools,
 * local receivers, connection changes, and Auditor UI toggles.
 */
class PhonePiSelfActionMonitor(
    @Suppress("UNUSED_PARAMETER") context: Context,
    private val emit: (AuditEvent) -> Unit,
) : AuditMonitor {
    override val id = AuditMonitorId.PHONEPI_SELF_ACTION
    override val title = "PhonePi actions"
    override val description =
        "Logs remote tool calls, local timers and message actions, connection changes, and Auditor toggles."
    override val category = AuditCategory.PHONEPI_ACTION
    override val defaultEnabled = true
    override val requiredPermissions = emptyList<String>()

    @Volatile
    override var isRunning: Boolean = false
        private set

    override fun start() {
        isRunning = true
    }

    override fun stop() {
        isRunning = false
    }

    fun record(
        action: String,
        stream: String? = null,
        oldValue: String? = null,
        newValue: String? = null,
        details: JsonObject = buildJsonObject { },
    ) {
        if (!isRunning) return
        emit(
            AuditEvent(
                category = AuditCategory.PHONEPI_ACTION,
                action = action,
                source = AuditSource.PHONEPI,
                stream = stream,
                oldValue = oldValue,
                newValue = newValue,
                detailsJson = AuditRedactor.redactObject(details).toString(),
            ),
        )
    }

    fun recordTool(tool: String, requestId: String, status: String, params: JsonObject) {
        record(
            action = "tool",
            stream = tool,
            newValue = status,
            details = buildJsonObject {
                put("requestId", requestId)
                put("params", AuditRedactor.redactParams(params))
            },
        )
    }
}
