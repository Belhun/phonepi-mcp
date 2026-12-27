package dev.phonepi.companion.audit

import android.content.Context
import android.util.Log
import dev.phonepi.companion.audit.monitors.ConnectivityAudioDeviceMonitor
import dev.phonepi.companion.audit.monitors.PhonePiSelfActionMonitor
import dev.phonepi.companion.audit.monitors.SystemSettingsMonitor
import dev.phonepi.companion.audit.monitors.VolumeAndAudioMonitor
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File

/**
 * Owns monitor lifecycle, persistence, retention, and server sync.
 * Starts with the PhonePi foreground service and stays up while that service runs.
 */
object SystemAuditManager {
    private const val TAG = "PhonePiAudit"
    private const val SYNC_BATCH = 40
    private const val SYNC_INTERVAL_MS = 15_000L

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val _monitorState = MutableStateFlow<List<AuditMonitorInfo>>(emptyList())
    val monitorState: StateFlow<List<AuditMonitorInfo>> = _monitorState.asStateFlow()

    @Volatile private var initialized = false
    @Volatile private var activeHolds = 0
    private lateinit var appContext: Context
    private lateinit var store: AuditStore
    private lateinit var prefs: AuditPrefs
    private lateinit var monitors: List<AuditMonitor>
    private lateinit var selfMonitor: PhonePiSelfActionMonitor
    private var syncJob: Job? = null
    private val flushMutex = Mutex()
    @Volatile private var syncOwner: Any? = null
    @Volatile private var syncSender: ((String) -> Boolean)? = null

    @Synchronized
    fun init(context: Context) {
        if (initialized) return
        appContext = context.applicationContext
        store = AuditStore(appContext)
        prefs = AuditPrefs(appContext)
        selfMonitor = PhonePiSelfActionMonitor(appContext, ::enqueue)
        monitors = listOf(
            VolumeAndAudioMonitor(appContext, ::enqueue),
            selfMonitor,
            SystemSettingsMonitor(appContext, ::enqueue),
            ConnectivityAudioDeviceMonitor(appContext, ::enqueue),
        )
        initialized = true
        publishMonitorState()
        scope.launch { store.prune() }
    }

    @Synchronized
    fun onForegroundServiceStarted(context: Context) {
        init(context)
        acquireHold()
    }

    @Synchronized
    fun onForegroundServiceStopped() {
        releaseHold()
    }

    @Synchronized
    fun onAuditorUiVisible(context: Context) {
        init(context)
        acquireHold()
    }

    @Synchronized
    fun onAuditorUiHidden() {
        releaseHold()
    }

    @Synchronized
    private fun acquireHold() {
        activeHolds++
        startEnabledMonitors()
        startSyncLoop()
    }

    @Synchronized
    private fun releaseHold() {
        if (!initialized) return
        activeHolds = (activeHolds - 1).coerceAtLeast(0)
        if (activeHolds == 0) {
            monitors.forEach { it.stop() }
            syncJob?.cancel()
            syncJob = null
            publishMonitorState()
        }
    }

    fun observeRecent(limit: Int = 200): Flow<List<AuditEvent>> {
        check(initialized) { "SystemAuditManager.init() first" }
        return store.observeRecent(limit)
    }

    suspend fun query(query: AuditQuery): List<AuditEvent> {
        if (!initialized) return emptyList()
        return store.query(query)
    }

    suspend fun exportJsonl(): File? {
        if (!initialized) return null
        return store.exportJsonl()
    }

    fun setMonitorEnabled(id: String, enabled: Boolean) {
        if (!initialized) return
        val monitor = monitors.firstOrNull { it.id == id } ?: return
        val disablingSelf = id == AuditMonitorId.PHONEPI_SELF_ACTION && !enabled
        if (disablingSelf) {
            recordPhonePiAction(
                action = "auditor_toggle",
                stream = id,
                newValue = "off",
            )
        }
        prefs.setEnabled(id, enabled)
        if (activeHolds > 0) {
            if (enabled) monitor.start() else monitor.stop()
        }
        if (!disablingSelf) {
            recordPhonePiAction(
                action = "auditor_toggle",
                stream = id,
                newValue = if (enabled) "on" else "off",
            )
        }
        publishMonitorState()
    }

    fun recordPhonePiAction(
        action: String,
        stream: String? = null,
        oldValue: String? = null,
        newValue: String? = null,
        details: JsonObject = buildJsonObject { },
    ) {
        if (!initialized || !prefs.isEnabled(selfMonitor)) return
        enqueue(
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
        recordPhonePiAction(
            action = "tool",
            stream = tool,
            newValue = status,
            details = buildJsonObject {
                put("requestId", requestId)
                put("params", AuditRedactor.redactParams(params))
            },
        )
    }

    @Synchronized
    fun setSyncSender(owner: Any, sender: (String) -> Boolean) {
        syncOwner = owner
        syncSender = sender
        scope.launch { flushUnsynced() }
    }

    @Synchronized
    fun clearSyncSender(owner: Any) {
        if (syncOwner === owner) {
            syncOwner = null
            syncSender = null
        }
    }

    fun onAuditAck(ids: List<String>) {
        if (!initialized || ids.isEmpty()) return
        scope.launch { store.markSynced(ids) }
    }

    fun usageAccessGranted(): Boolean =
        initialized && ForegroundAppReader.hasUsageAccess(appContext)

    private fun startEnabledMonitors() {
        monitors.forEach { monitor ->
            try {
                if (prefs.isEnabled(monitor)) monitor.start() else monitor.stop()
            } catch (e: Exception) {
                Log.w(TAG, "Failed to start ${monitor.id}: ${e.message}")
            }
        }
        publishMonitorState()
    }

    private fun enqueue(event: AuditEvent) {
        if (!initialized) return
        scope.launch {
            try {
                store.insert(event)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to store audit event: ${e.message}")
            }
        }
    }

    private fun startSyncLoop() {
        if (syncJob?.isActive == true) return
        syncJob = scope.launch {
            while (isActive) {
                flushUnsynced()
                delay(SYNC_INTERVAL_MS)
            }
        }
    }

    private suspend fun flushUnsynced() = flushMutex.withLock {
        val sender = syncSender ?: return@withLock
        val batch = store.unsynced(SYNC_BATCH)
        if (batch.isEmpty()) return@withLock
        val payload = buildJsonObject {
            put("type", "audit_events")
            put("events", JsonArray(batch.map { it.toJsonObject() }))
        }.toString()
        sender(payload)
    }

    private fun publishMonitorState() {
        if (!initialized) return
        _monitorState.value = monitors.map { monitor ->
            AuditMonitorInfo(
                id = monitor.id,
                title = monitor.title,
                description = monitor.description,
                category = monitor.category,
                defaultEnabled = monitor.defaultEnabled,
                requiredPermissions = monitor.requiredPermissions,
                enabled = prefs.isEnabled(monitor),
                running = monitor.isRunning,
            )
        }
    }
}
