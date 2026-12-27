package dev.phonepi.companion.audit

/** Caps: keep at most [MAX_EVENTS] rows and nothing older than [MAX_AGE_MS]. */
object AuditRetention {
    const val MAX_EVENTS = 5_000
    const val MAX_AGE_MS = 14L * 24 * 60 * 60 * 1000

    fun cutoffMs(nowMs: Long = System.currentTimeMillis()): Long = nowMs - MAX_AGE_MS

    fun excessCount(currentCount: Int, maxEvents: Int = MAX_EVENTS): Int =
        (currentCount - maxEvents).coerceAtLeast(0)
}
