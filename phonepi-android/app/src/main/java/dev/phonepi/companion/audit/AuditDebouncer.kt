package dev.phonepi.companion.audit

/**
 * Drops identical fingerprints that arrive inside [windowMs]. Used so audio
 * device / playback callbacks do not spam the same routing snapshot.
 */
class AuditDebouncer(
    private val windowMs: Long = 400L,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    private val lastSeen = mutableMapOf<String, Long>()

    @Synchronized
    fun shouldEmit(fingerprint: String): Boolean {
        val now = clock()
        val previous = lastSeen[fingerprint]
        if (previous != null && now - previous < windowMs) {
            return false
        }
        lastSeen[fingerprint] = now
        if (lastSeen.size > 200) {
            val cutoff = now - windowMs * 4
            lastSeen.entries.removeAll { it.value < cutoff }
        }
        return true
    }
}
