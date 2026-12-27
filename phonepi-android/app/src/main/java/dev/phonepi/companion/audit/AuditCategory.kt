package dev.phonepi.companion.audit

/** Event categories stored on every [AuditEvent] and used by UI filters. */
object AuditCategory {
    const val VOLUME = "volume"
    const val AUDIO_MODE = "audio_mode"
    const val AUDIO_ROUTING = "audio_routing"
    const val DND = "dnd"
    const val SETTINGS = "settings"
    const val CONNECTIVITY = "connectivity"
    const val PHONEPI_ACTION = "phonepi_action"

    val VOLUME_AND_AUDIO = setOf(VOLUME, AUDIO_MODE, AUDIO_ROUTING, DND)
}

object AuditSource {
    const val PHONEPI = "phonepi"
    const val EXTERNAL_OR_SYSTEM = "external_or_system"
}

object AuditMonitorId {
    const val VOLUME_AND_AUDIO = "volume_and_audio"
    const val PHONEPI_SELF_ACTION = "phonepi_self_action"
    const val SYSTEM_SETTINGS = "system_settings"
    const val CONNECTIVITY_AUDIO = "connectivity_audio"
}
