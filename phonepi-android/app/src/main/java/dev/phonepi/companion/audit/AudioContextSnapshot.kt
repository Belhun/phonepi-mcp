package dev.phonepi.companion.audit

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Best-effort audio snapshot attached to volume and routing events. */
object AudioContextSnapshot {
    fun capture(context: Context): String {
        val audio = context.getSystemService(AudioManager::class.java) ?: return "{}"
        return try {
            buildJsonObject {
                put("audioMode", AuditLabels.audioMode(audio.mode))
                put("ringerMode", AuditLabels.ringerMode(audio.ringerMode))
                put("musicActive", audio.isMusicActive)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    val comm = audio.communicationDevice
                    if (comm != null) put("communicationDevice", AuditLabels.deviceType(comm.type))
                }
                val connected = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
                    .map { AuditLabels.deviceType(it.type) }
                    .distinct()
                    .sorted()
                if (connected.isNotEmpty()) {
                    put("connectedOutputs", connected.joinToString("+"))
                }
                val active = activeOutput(audio)
                if (active != null) {
                    put("outputDevice", AuditLabels.deviceType(active.type))
                    val name = active.productName?.toString()?.takeIf { it.isNotBlank() }
                    if (name != null) put("outputDeviceName", name)
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    put("recordingActive", audio.activeRecordingConfigurations.isNotEmpty())
                }
            }.toString()
        } catch (_: Exception) {
            "{}"
        }
    }

    fun merge(baseJson: String, extraJson: String): String {
        return try {
            val base = kotlinx.serialization.json.Json.parseToJsonElement(baseJson)
            val extra = kotlinx.serialization.json.Json.parseToJsonElement(extraJson)
            val merged = buildJsonObject {
                (base as? kotlinx.serialization.json.JsonObject)?.forEach { (k, v) -> put(k, v) }
                (extra as? kotlinx.serialization.json.JsonObject)?.forEach { (k, v) -> put(k, v) }
            }
            merged.toString()
        } catch (_: Exception) {
            extraJson
        }
    }

    private fun activeOutput(audio: AudioManager): AudioDeviceInfo? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            audio.communicationDevice?.let { return it }
        }
        return null
    }
}
