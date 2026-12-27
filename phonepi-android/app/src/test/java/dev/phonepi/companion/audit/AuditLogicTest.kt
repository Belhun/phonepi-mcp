package dev.phonepi.companion.audit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AuditLogicTest {
    @Test
    fun attributionTagsRecentPhonePiWrites() {
        var now = 1_000L
        val attribution = AuditAttribution(windowMs = 2_000L, clock = { now })
        attribution.noteWrite("find_phone", "alarm", atMs = 1_000L)
        val (source, reason) = attribution.attribute("alarm", atMs = 2_500L)
        assertEquals(AuditSource.PHONEPI, source)
        assertEquals("find_phone", reason)
    }

    @Test
    fun attributionExpiresAfterWindow() {
        val attribution = AuditAttribution(windowMs = 2_000L, clock = { 5_000L })
        attribution.noteWrite("set_volume", "music", atMs = 1_000L)
        val (source, reason) = attribution.attribute("music", atMs = 5_000L)
        assertEquals(AuditSource.EXTERNAL_OR_SYSTEM, source)
        assertNull(reason)
    }

    @Test
    fun attributionIgnoresDifferentStream() {
        val attribution = AuditAttribution(windowMs = 2_000L, clock = { 1_100L })
        attribution.noteWrite("set_volume", "music", atMs = 1_000L)
        val (source, _) = attribution.attribute("ring", atMs = 1_100L)
        assertEquals(AuditSource.EXTERNAL_OR_SYSTEM, source)
    }

    @Test
    fun debouncerDropsIdenticalFingerprintsInsideWindow() {
        var now = 0L
        val debouncer = AuditDebouncer(windowMs = 400L, clock = { now })
        assertTrue(debouncer.shouldEmit("routing:speaker"))
        now = 200L
        assertFalse(debouncer.shouldEmit("routing:speaker"))
        now = 500L
        assertTrue(debouncer.shouldEmit("routing:speaker"))
        assertTrue(debouncer.shouldEmit("routing:earpiece"))
    }

    @Test
    fun queryFiltersAndClampsLimit() {
        val events = listOf(
            sample(1, 10, "volume", "phonepi"),
            sample(2, 20, "settings", "external_or_system"),
            sample(3, 30, "volume", "external_or_system"),
        )
        val result = events.applyQuery(
            AuditQuery(sinceMs = 15, category = "volume", source = "external_or_system", limit = 999),
        )
        assertEquals(1, result.size)
        assertEquals("3", result[0].id)
        assertEquals(200, AuditQuery(limit = 999).clamped().limit)
        assertEquals(50, AuditQuery().clamped().limit)
    }

    @Test
    fun redactorStripsSecretsAndClipsBodies() {
        val redacted = AuditRedactor.redactJson(
            """{"tool":"copy_to_clipboard","wsToken":"abc","text":"${"x".repeat(120)}"}""",
        )
        assertTrue(redacted.contains("[redacted]"))
        assertFalse(redacted.contains("abc"))
        assertTrue(redacted.contains("…") || redacted.length < 160)
        val credential = AuditRedactor.redactJson(
            """{"text":"Authorization: Bearer audit-example"}""",
        )
        assertFalse(credential.contains("audit-example"))
    }

    @Test
    fun debouncerResetsWhenClockMovesBackward() {
        var now = 1_000L
        val debouncer = AuditDebouncer(windowMs = 400L, clock = { now })
        assertTrue(debouncer.shouldEmit("route:speaker"))
        now = 100L
        assertTrue(debouncer.shouldEmit("route:speaker"))
    }

    @Test
    fun retentionCapsAreStable() {
        assertEquals(5_000, AuditRetention.MAX_EVENTS)
        assertEquals(0, AuditRetention.excessCount(12))
        assertEquals(3, AuditRetention.excessCount(5_003))
        assertTrue(AuditRetention.cutoffMs(AuditRetention.MAX_AGE_MS + 50) == 50L)
    }

    @Test
    fun labelsCoverCallAndMediaStreams() {
        assertEquals("voice_call", AuditLabels.streamName(0))
        assertEquals("music", AuditLabels.streamName(3))
        assertEquals("in_communication", AuditLabels.audioMode(3))
        assertEquals("bluetooth_sco", AuditLabels.deviceType(7))
        assertEquals("vibrate", AuditLabels.ringerMode(1))
    }

    private fun sample(
        id: Int,
        timestampMs: Long,
        category: String,
        source: String,
    ) = AuditEvent(
        id = id.toString(),
        timestampMs = timestampMs,
        category = category,
        action = "changed",
        source = source,
    )
}
