package dev.phonepi.companion.audit.monitors

import android.content.Context
import android.database.ContentObserver
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import dev.phonepi.companion.audit.AuditCategory
import dev.phonepi.companion.audit.AuditEvent
import dev.phonepi.companion.audit.AuditMonitor
import dev.phonepi.companion.audit.AuditMonitorId
import dev.phonepi.companion.audit.AuditSource
import dev.phonepi.companion.audit.ForegroundAppReader
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Optional observer for a short list of System / Global settings.
 * Default off. Logs old → new values when a watched key changes.
 */
class SystemSettingsMonitor(
    context: Context,
    private val emit: (AuditEvent) -> Unit,
) : AuditMonitor {
    private val appContext = context.applicationContext
    private val handler = Handler(Looper.getMainLooper())
    private val lastValues = mutableMapOf<String, String?>()
    private val observers = mutableListOf<ContentObserver>()

    override val id = AuditMonitorId.SYSTEM_SETTINGS
    override val title = "System settings"
    override val description =
        "Logs brightness, auto-rotate, airplane mode, DND, Bluetooth, and Wi-Fi setting changes."
    override val category = AuditCategory.SETTINGS
    override val defaultEnabled = false
    override val requiredPermissions = emptyList<String>()

    @Volatile
    override var isRunning: Boolean = false
        private set

    override fun start() {
        if (isRunning) return
        WATCHED.forEach { watched ->
            lastValues[watched.key] = readValue(watched)
            val observer = object : ContentObserver(handler) {
                override fun onChange(selfChange: Boolean, uri: Uri?) {
                    onKeyChanged(watched)
                }
            }
            observers += observer
            appContext.contentResolver.registerContentObserver(watched.uri, false, observer)
        }
        isRunning = true
    }

    override fun stop() {
        if (!isRunning) return
        observers.forEach { appContext.contentResolver.unregisterContentObserver(it) }
        observers.clear()
        isRunning = false
    }

    private fun onKeyChanged(watched: WatchedSetting) {
        val next = readValue(watched)
        val previous = lastValues[watched.key]
        if (previous == next) return
        lastValues[watched.key] = next
        emit(
            AuditEvent(
                category = if (watched.key == "zen_mode") AuditCategory.DND else AuditCategory.SETTINGS,
                action = "setting_changed",
                source = AuditSource.EXTERNAL_OR_SYSTEM,
                stream = watched.key,
                oldValue = previous,
                newValue = next,
                detailsJson = buildJsonObject {
                    put("table", watched.table)
                }.toString(),
                foregroundApp = ForegroundAppReader.currentPackage(appContext),
            ),
        )
    }

    private fun readValue(watched: WatchedSetting): String? = try {
        when (watched.table) {
            "system" -> Settings.System.getString(appContext.contentResolver, watched.key)
            else -> Settings.Global.getString(appContext.contentResolver, watched.key)
        }
    } catch (_: Exception) {
        null
    }

    private data class WatchedSetting(
        val table: String,
        val key: String,
        val uri: Uri,
    )

    companion object {
        private val WATCHED = listOf(
            WatchedSetting("system", Settings.System.SCREEN_BRIGHTNESS, Settings.System.getUriFor(Settings.System.SCREEN_BRIGHTNESS)),
            WatchedSetting("system", Settings.System.ACCELEROMETER_ROTATION, Settings.System.getUriFor(Settings.System.ACCELEROMETER_ROTATION)),
            WatchedSetting("global", Settings.Global.AIRPLANE_MODE_ON, Settings.Global.getUriFor(Settings.Global.AIRPLANE_MODE_ON)),
            WatchedSetting("global", "zen_mode", Settings.Global.getUriFor("zen_mode")),
            WatchedSetting("global", Settings.Global.BLUETOOTH_ON, Settings.Global.getUriFor(Settings.Global.BLUETOOTH_ON)),
            WatchedSetting("global", Settings.Global.WIFI_ON, Settings.Global.getUriFor(Settings.Global.WIFI_ON)),
        )
    }
}
