package dev.phonepi.companion.audit.monitors

import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.AudioPlaybackConfiguration
import android.media.AudioRecordingConfiguration
import android.os.Build
import android.os.Handler
import android.os.Looper
import dev.phonepi.companion.audit.AudioContextSnapshot
import dev.phonepi.companion.audit.AuditCategory
import dev.phonepi.companion.audit.AuditEvent
import dev.phonepi.companion.audit.AuditLabels
import dev.phonepi.companion.audit.AuditMonitor
import dev.phonepi.companion.audit.AuditMonitorId
import dev.phonepi.companion.audit.ForegroundAppReader
import dev.phonepi.companion.audit.PhonePiAudioWriteTracker
import dev.phonepi.companion.audit.registerAuditReceiver
import dev.phonepi.companion.audit.unregisterAuditReceiver
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Watches volume, ringer, DND, audio mode, routing, mic, and playback.
 * Android does not name the app that changed volume, so attribution uses
 * PhonePi's own write window plus optional Usage Access.
 */
class VolumeAndAudioMonitor(
    context: Context,
    private val emit: (AuditEvent) -> Unit,
) : AuditMonitor {
    private val appContext = context.applicationContext
    private val audio = appContext.getSystemService(AudioManager::class.java)
    private val notifications = appContext.getSystemService(NotificationManager::class.java)
    private val handler = Handler(Looper.getMainLooper())

    override val id = AuditMonitorId.VOLUME_AND_AUDIO
    override val title = "Volume and audio"
    override val description =
        "Logs volume, ringer, DND, audio mode, routing, mic, and playback changes from any app or the system."
    override val category = AuditCategory.VOLUME
    override val defaultEnabled = true
    override val requiredPermissions = emptyList<String>()

    @Volatile
    override var isRunning: Boolean = false
        private set

    private var lastVolumes = mutableMapOf<Int, Int>()
    private var lastRinger: Int? = null
    private var lastFilter: Int? = null
    private var lastMode: Int? = null
    private var lastRouting: String? = null
    private var lastPlayback: String? = null
    private var lastRecording: String? = null

    private val volumeReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                VOLUME_CHANGED_ACTION -> onVolume(intent)
                AudioManager.RINGER_MODE_CHANGED_ACTION -> onRinger(intent)
                NotificationManager.ACTION_INTERRUPTION_FILTER_CHANGED -> onDnd()
            }
        }
    }

    private val deviceCallback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) = onRouting("devices_added")
        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) = onRouting("devices_removed")
    }

    private val playbackCallback = object : AudioManager.AudioPlaybackCallback() {
        override fun onPlaybackConfigChanged(configs: MutableList<AudioPlaybackConfiguration>) {
            onPlayback(configs)
        }
    }

    private val recordingCallback = object : AudioManager.AudioRecordingCallback() {
        override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>) {
            onRecording(configs)
        }
    }

    private var modeListener: AudioManager.OnModeChangedListener? = null
    private var communicationListener: AudioManager.OnCommunicationDeviceChangedListener? = null

    override fun start() {
        if (isRunning) return
        snapshotBaselines()
        val filter = IntentFilter().apply {
            addAction(VOLUME_CHANGED_ACTION)
            addAction(AudioManager.RINGER_MODE_CHANGED_ACTION)
            addAction(NotificationManager.ACTION_INTERRUPTION_FILTER_CHANGED)
        }
        appContext.registerAuditReceiver(volumeReceiver, filter)
        audio?.registerAudioDeviceCallback(deviceCallback, handler)
        audio?.registerAudioPlaybackCallback(playbackCallback, handler)
        audio?.registerAudioRecordingCallback(recordingCallback, handler)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val listener = AudioManager.OnModeChangedListener { mode -> onMode(mode) }
            modeListener = listener
            audio?.addOnModeChangedListener(appContext.mainExecutor, listener)
            val commListener = AudioManager.OnCommunicationDeviceChangedListener {
                onRouting("route_changed")
            }
            communicationListener = commListener
            audio?.addOnCommunicationDeviceChangedListener(appContext.mainExecutor, commListener)
        }
        isRunning = true
    }

    override fun stop() {
        if (!isRunning) return
        appContext.unregisterAuditReceiver(volumeReceiver)
        audio?.unregisterAudioDeviceCallback(deviceCallback)
        audio?.unregisterAudioPlaybackCallback(playbackCallback)
        audio?.unregisterAudioRecordingCallback(recordingCallback)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            modeListener?.let { audio?.removeOnModeChangedListener(it) }
            communicationListener?.let { audio?.removeOnCommunicationDeviceChangedListener(it) }
        }
        modeListener = null
        communicationListener = null
        isRunning = false
    }

    private fun snapshotBaselines() {
        val manager = audio ?: return
        STREAMS.forEach { stream ->
            lastVolumes[stream] = manager.getStreamVolume(stream)
        }
        lastRinger = manager.ringerMode
        lastFilter = notifications?.currentInterruptionFilter
        lastMode = manager.mode
        lastRouting = routingFingerprint()
        lastPlayback = playbackFingerprint(manager.activePlaybackConfigurations)
        lastRecording = recordingFingerprint(manager.activeRecordingConfigurations)
    }

    private fun onVolume(intent: Intent) {
        val streamType = intent.getIntExtra(EXTRA_VOLUME_STREAM_TYPE, -1)
        if (streamType < 0) return
        val newIndex = intent.getIntExtra(EXTRA_VOLUME_STREAM_VALUE, audio?.getStreamVolume(streamType) ?: -1)
        val oldIndex = intent.getIntExtra(
            EXTRA_PREV_VOLUME_STREAM_VALUE,
            lastVolumes[streamType] ?: newIndex,
        )
        lastVolumes[streamType] = newIndex
        if (oldIndex == newIndex) return
        val stream = AuditLabels.streamName(streamType)
        val maxIndex = audio?.getStreamMaxVolume(streamType)
        emitChange(
            category = AuditCategory.VOLUME,
            action = "volume_changed",
            stream = stream,
            oldValue = oldIndex.toString(),
            newValue = newIndex.toString(),
            extra = buildJsonObject {
                if (maxIndex != null) put("maxIndex", maxIndex)
                put("streamType", streamType)
            }.toString(),
        )
    }

    private fun onRinger(intent: Intent) {
        val mode = intent.getIntExtra(AudioManager.EXTRA_RINGER_MODE, audio?.ringerMode ?: return)
        val previous = lastRinger
        lastRinger = mode
        if (previous == mode) return
        emitChange(
            category = AuditCategory.VOLUME,
            action = "ringer_mode_changed",
            stream = "ringer",
            oldValue = previous?.let { AuditLabels.ringerMode(it) },
            newValue = AuditLabels.ringerMode(mode),
        )
    }

    private fun onDnd() {
        val filter = notifications?.currentInterruptionFilter ?: return
        val previous = lastFilter
        lastFilter = filter
        if (previous == filter) return
        emitChange(
            category = AuditCategory.DND,
            action = "interruption_filter_changed",
            stream = "dnd",
            oldValue = previous?.let { AuditLabels.interruptionFilter(it) },
            newValue = AuditLabels.interruptionFilter(filter),
        )
    }

    private fun onMode(mode: Int) {
        val previous = lastMode
        lastMode = mode
        if (previous == mode) return
        emitChange(
            category = AuditCategory.AUDIO_MODE,
            action = "audio_mode_changed",
            stream = "mode",
            oldValue = previous?.let { AuditLabels.audioMode(it) },
            newValue = AuditLabels.audioMode(mode),
        )
    }

    private fun onRouting(reason: String) {
        val fingerprint = routingFingerprint()
        if (fingerprint == lastRouting) return
        val previous = lastRouting
        lastRouting = fingerprint
        emitChange(
            category = AuditCategory.AUDIO_ROUTING,
            action = reason,
            stream = "output",
            oldValue = previous,
            newValue = fingerprint,
        )
    }

    private fun onPlayback(configs: List<AudioPlaybackConfiguration>) {
        val fingerprint = playbackFingerprint(configs)
        if (fingerprint == lastPlayback) return
        val previous = lastPlayback
        lastPlayback = fingerprint
        emitChange(
            category = AuditCategory.AUDIO_ROUTING,
            action = "playback_changed",
            stream = "playback",
            oldValue = previous,
            newValue = fingerprint,
        )
    }

    private fun onRecording(configs: List<AudioRecordingConfiguration>) {
        val fingerprint = recordingFingerprint(configs)
        if (fingerprint == lastRecording) return
        val previous = lastRecording
        lastRecording = fingerprint
        emitChange(
            category = AuditCategory.AUDIO_ROUTING,
            action = "recording_changed",
            stream = "mic",
            oldValue = previous,
            newValue = fingerprint,
        )
    }

    private fun emitChange(
        category: String,
        action: String,
        stream: String?,
        oldValue: String?,
        newValue: String?,
        extra: String = "{}",
    ) {
        val (source, reason) = PhonePiAudioWriteTracker.attribute(stream)
        val contextJson = AudioContextSnapshot.capture(appContext)
        val details = AudioContextSnapshot.merge(
            contextJson,
            buildJsonObject {
                if (reason != null) put("phonepiReason", reason)
                put("attribution", "PhonePi write window is 2s. Android does not name the app that changed volume.")
            }.toString(),
        )
        emit(
            AuditEvent(
                category = category,
                action = action,
                source = source,
                stream = stream,
                oldValue = oldValue,
                newValue = newValue,
                detailsJson = AudioContextSnapshot.merge(details, extra),
                foregroundApp = ForegroundAppReader.currentPackage(appContext),
            ),
        )
    }

    private fun routingFingerprint(): String {
        val manager = audio ?: return "unknown"
        val outputs = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
            .map { AuditLabels.deviceType(it.type) }
            .distinct()
            .sorted()
        val connected = outputs.joinToString("+").ifEmpty { "none" }
        val selected = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            manager.communicationDevice?.let { AuditLabels.deviceType(it.type) }
        } else {
            null
        }
        return if (selected != null) "$connected|$selected" else connected
    }

    private fun playbackFingerprint(configs: List<AudioPlaybackConfiguration>): String {
        if (configs.isEmpty()) {
            return if (audio?.isMusicActive == true) "active" else "idle"
        }
        return "active:${configs.size}"
    }

    private fun recordingFingerprint(configs: List<AudioRecordingConfiguration>): String =
        if (configs.isEmpty()) "idle" else "active:${configs.size}"

    companion object {
        const val VOLUME_CHANGED_ACTION = "android.media.VOLUME_CHANGED_ACTION"
        const val EXTRA_VOLUME_STREAM_TYPE = "android.media.EXTRA_VOLUME_STREAM_TYPE"
        const val EXTRA_VOLUME_STREAM_VALUE = "android.media.EXTRA_VOLUME_STREAM_VALUE"
        const val EXTRA_PREV_VOLUME_STREAM_VALUE = "android.media.EXTRA_PREV_VOLUME_STREAM_VALUE"

        private val STREAMS = intArrayOf(
            AudioManager.STREAM_VOICE_CALL,
            AudioManager.STREAM_SYSTEM,
            AudioManager.STREAM_RING,
            AudioManager.STREAM_MUSIC,
            AudioManager.STREAM_ALARM,
            AudioManager.STREAM_NOTIFICATION,
        )
    }
}
