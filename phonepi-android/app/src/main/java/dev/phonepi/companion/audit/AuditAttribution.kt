package dev.phonepi.companion.audit

/**
 * Correlates a system change with a recent PhonePi write. Changes inside
 * [windowMs] of a PhonePi audio/volume write are tagged as PhonePi.
 */
class AuditAttribution(
    private val windowMs: Long = 2_000L,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    data class Write(
        val timestampMs: Long,
        val reason: String,
        val stream: String? = null,
    )

    @Volatile
    private var lastWrite: Write? = null

    fun noteWrite(reason: String, stream: String? = null, atMs: Long = clock()) {
        lastWrite = Write(atMs, reason, stream)
    }

    fun lastWrite(): Write? = lastWrite

    fun attribute(stream: String? = null, atMs: Long = clock()): Pair<String, String?> {
        val write = lastWrite ?: return AuditSource.EXTERNAL_OR_SYSTEM to null
        if (atMs - write.timestampMs > windowMs || atMs < write.timestampMs) {
            return AuditSource.EXTERNAL_OR_SYSTEM to null
        }
        if (stream != null && write.stream != null && stream != write.stream) {
            return AuditSource.EXTERNAL_OR_SYSTEM to null
        }
        return AuditSource.PHONEPI to write.reason
    }
}
