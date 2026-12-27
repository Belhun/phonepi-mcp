package dev.phonepi.companion.audit

/**
 * One pluggable watcher. [SystemAuditManager] owns lifecycle and persistence
 * of the on/off toggle. Monitors must be safe to start and stop more than once.
 */
interface AuditMonitor {
    val id: String
    val title: String
    val description: String
    val category: String
    val defaultEnabled: Boolean
    val requiredPermissions: List<String>
    val isRunning: Boolean

    fun start()
    fun stop()
}

data class AuditMonitorInfo(
    val id: String,
    val title: String,
    val description: String,
    val category: String,
    val defaultEnabled: Boolean,
    val requiredPermissions: List<String>,
    val enabled: Boolean,
    val running: Boolean,
)
