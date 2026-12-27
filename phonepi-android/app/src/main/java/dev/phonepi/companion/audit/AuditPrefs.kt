package dev.phonepi.companion.audit

import android.content.Context
import android.content.SharedPreferences

/** Per-monitor on/off toggles. Missing keys fall back to [AuditMonitor.defaultEnabled]. */
class AuditPrefs(context: Context) {
    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun isEnabled(monitor: AuditMonitor): Boolean =
        prefs.getBoolean(key(monitor.id), monitor.defaultEnabled)

    fun setEnabled(monitorId: String, enabled: Boolean) {
        prefs.edit().putBoolean(key(monitorId), enabled).apply()
    }

    companion object {
        private const val PREFS = "phonepi_audit"
        private fun key(id: String) = "monitor_$id"
    }
}
