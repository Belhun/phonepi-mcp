package dev.phonepi.companion.audit

/**
 * Records the last PhonePi audio/volume write so [VolumeAndAudioMonitor] can
 * tag matching system broadcasts as `source: phonepi` for about two seconds.
 *
 * Call this immediately before PhonePi changes volume, ringer, routing, or
 * starts/stops its own playback.
 */
object PhonePiAudioWriteTracker {
    private val attribution = AuditAttribution()

    fun noteWrite(reason: String, stream: String? = null) {
        attribution.noteWrite(reason, stream)
    }

    fun attribute(stream: String? = null): Pair<String, String?> =
        attribution.attribute(stream)

    internal fun attributionForTests(): AuditAttribution = attribution
}
