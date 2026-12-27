package dev.phonepi.companion.audit

/**
 * Drops identical fingerprints that arrive inside [windowMs]. Used so audio
 * device callbacks do not spam the same routing snapshot.
 */
class AuditDebouncer(
    private val windowMs: Long = 400L,
    private val clock: () -> Long = { System.nanoTime() / 1_000_000L },
) {
    private val lastSeen = mutableMapOf<String, Long>()

    @Synchronized
    fun shouldEmit(fingerprint: String): Boolean {
        val now = clock()
        val previous = lastSeen[fingerprint]
        if (previous != null) {
            val elapsed = now - previous
            if (elapsed in 0 until windowMs) {
                return false
            }
        }
        lastSeen[fingerprint] = now
        if (lastSeen.size > 200) {
            val cutoff = now - windowMs * 4
            lastSeen.entries.removeAll { it.value < cutoff || it.value > now }
        }
        return true
    }
}
