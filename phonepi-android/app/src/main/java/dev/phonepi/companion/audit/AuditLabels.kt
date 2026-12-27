package dev.phonepi.companion.audit

/** Human-readable labels for stream types, modes, and devices. Pure Kotlin. */
object AuditLabels {
    fun streamName(streamType: Int): String = when (streamType) {
        0 -> "voice_call"
        1 -> "system"
        2 -> "ring"
        3 -> "music"
        4 -> "alarm"
        5 -> "notification"
        6 -> "bluetooth_sco"
        7 -> "system_enforced"
        8 -> "dtmf"
        9 -> "tts"
        10 -> "accessibility"
        else -> "stream_$streamType"
    }

    fun ringerMode(mode: Int): String = when (mode) {
        0 -> "silent"
        1 -> "vibrate"
        2 -> "normal"
        else -> "ringer_$mode"
    }

    fun audioMode(mode: Int): String = when (mode) {
        0 -> "normal"
        1 -> "ringtone"
        2 -> "in_call"
        3 -> "in_communication"
        4 -> "call_screening"
        5 -> "call_redirect"
        6 -> "communication_redirect"
        else -> "mode_$mode"
    }

    fun interruptionFilter(filter: Int): String = when (filter) {
        1 -> "all"
        2 -> "priority"
        3 -> "none"
        4 -> "alarms"
        else -> "unknown"
    }

    fun deviceType(type: Int): String = when (type) {
        1 -> "earpiece"
        2 -> "speaker"
        3 -> "wired_headset"
        4 -> "wired_headphones"
        7 -> "bluetooth_sco"
        8 -> "bluetooth_a2dp"
        11 -> "usb_device"
        12 -> "usb_accessory"
        15 -> "built_in_mic"
        22 -> "usb_headset"
        26 -> "ble_headset"
        27 -> "ble_speaker"
        else -> "device_$type"
    }
}
