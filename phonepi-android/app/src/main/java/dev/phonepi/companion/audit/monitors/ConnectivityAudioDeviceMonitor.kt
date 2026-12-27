package dev.phonepi.companion.audit.monitors

import android.Manifest
import android.bluetooth.BluetoothDevice
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioManager
import android.os.Build
import androidx.core.content.ContextCompat
import dev.phonepi.companion.audit.AuditCategory
import dev.phonepi.companion.audit.AuditDebouncer
import dev.phonepi.companion.audit.AuditEvent
import dev.phonepi.companion.audit.AuditMonitor
import dev.phonepi.companion.audit.AuditMonitorId
import dev.phonepi.companion.audit.AuditSource
import dev.phonepi.companion.audit.ForegroundAppReader
import dev.phonepi.companion.audit.registerAuditReceiver
import dev.phonepi.companion.audit.unregisterAuditReceiver
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Optional Bluetooth / headset / SCO watcher. Default off.
 * Helps correlate call-time handoffs with volume jumps.
 */
class ConnectivityAudioDeviceMonitor(
    context: Context,
    private val emit: (AuditEvent) -> Unit,
) : AuditMonitor {
    private val appContext = context.applicationContext
    private val debouncer = AuditDebouncer(windowMs = 500L)

    override val id = AuditMonitorId.CONNECTIVITY_AUDIO
    override val title = "Bluetooth and headset"
    override val description =
        "Logs Bluetooth connect/disconnect, headset plug events, and SCO audio state during calls."
    override val category = AuditCategory.CONNECTIVITY
    override val defaultEnabled = false
    override val requiredPermissions: List<String> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            listOf(Manifest.permission.BLUETOOTH_CONNECT)
        } else {
            emptyList()
        }

    @Volatile
    override var isRunning: Boolean = false
        private set

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                BluetoothDevice.ACTION_ACL_CONNECTED -> onBluetooth(intent, "bluetooth_connected")
                BluetoothDevice.ACTION_ACL_DISCONNECTED -> onBluetooth(intent, "bluetooth_disconnected")
                Intent.ACTION_HEADSET_PLUG -> onHeadset(intent)
                AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED -> onSco(intent)
            }
        }
    }

    override fun start() {
        if (isRunning) return
        val filter = IntentFilter().apply {
            addAction(BluetoothDevice.ACTION_ACL_CONNECTED)
            addAction(BluetoothDevice.ACTION_ACL_DISCONNECTED)
            addAction(Intent.ACTION_HEADSET_PLUG)
            addAction(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED)
        }
        appContext.registerAuditReceiver(receiver, filter)
        isRunning = true
    }

    override fun stop() {
        if (!isRunning) return
        appContext.unregisterAuditReceiver(receiver)
        isRunning = false
    }

    private fun onBluetooth(intent: Intent, action: String) {
        val device = bluetoothDevice(intent)
        val name = deviceName(device)
        val identity = deviceIdentity(device)
        val fingerprint = "$action:$identity:$name"
        if (!debouncer.shouldEmit(fingerprint)) return
        emitEvent(
            action = action,
            stream = "bluetooth",
            newValue = name,
            details = buildJsonObject {
                put("deviceName", name)
                put("permissionGranted", hasBluetoothConnect())
            }.toString(),
        )
    }

    private fun onHeadset(intent: Intent) {
        val state = intent.getIntExtra("state", -1)
        val name = intent.getStringExtra("name") ?: "headset"
        val mic = intent.getIntExtra("microphone", -1)
        val plugged = if (state == 1) "plugged" else "unplugged"
        if (!debouncer.shouldEmit("headset:$plugged:$name")) return
        emitEvent(
            action = "headset_plug",
            stream = "headset",
            newValue = plugged,
            details = buildJsonObject {
                put("name", name)
                put("microphone", mic == 1)
            }.toString(),
        )
    }

    private fun onSco(intent: Intent) {
        val state = intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, -1)
        val previous = intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_PREVIOUS_STATE, -1)
        val label = scoLabel(state)
        if (!debouncer.shouldEmit("sco:$label")) return
        emitEvent(
            action = "sco_audio_state",
            stream = "sco",
            oldValue = scoLabel(previous),
            newValue = label,
            details = "{}",
        )
    }

    private fun emitEvent(
        action: String,
        stream: String,
        oldValue: String? = null,
        newValue: String?,
        details: String,
    ) {
        emit(
            AuditEvent(
                category = AuditCategory.CONNECTIVITY,
                action = action,
                source = AuditSource.EXTERNAL_OR_SYSTEM,
                stream = stream,
                oldValue = oldValue,
                newValue = newValue,
                detailsJson = details,
                foregroundApp = ForegroundAppReader.currentPackage(appContext),
            ),
        )
    }

    private fun bluetoothDevice(intent: Intent): BluetoothDevice? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
        }

    private fun deviceIdentity(device: BluetoothDevice?): String {
        if (device == null) return "unknown"
        if (!hasBluetoothConnect()) return "unknown"
        return try {
            device.address?.hashCode()?.toString() ?: "unknown"
        } catch (_: SecurityException) {
            "unknown"
        }
    }

    private fun deviceName(device: BluetoothDevice?): String {
        if (device == null) return "bluetooth_device"
        if (!hasBluetoothConnect()) return "bluetooth_device"
        return try {
            device.name?.takeIf { it.isNotBlank() } ?: "bluetooth_device"
        } catch (_: SecurityException) {
            "bluetooth_device"
        }
    }

    private fun hasBluetoothConnect(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
        return ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.BLUETOOTH_CONNECT,
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun scoLabel(state: Int): String = when (state) {
        AudioManager.SCO_AUDIO_STATE_DISCONNECTED -> "disconnected"
        AudioManager.SCO_AUDIO_STATE_CONNECTED -> "connected"
        AudioManager.SCO_AUDIO_STATE_CONNECTING -> "connecting"
        AudioManager.SCO_AUDIO_STATE_ERROR -> "error"
        else -> "unknown"
    }
}
