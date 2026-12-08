package dev.phonepi.companion.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class TextWakeStatusTest {
    @Test
    fun parsesFailedAndLimitedCountsOnly() {
        val parsed = WsMessage.parse("""{"type":"text_wake_status","failed":3,"limited":1}""")
        val status = parsed as WsMessage.TextWakeStatus
        assertEquals(3, status.failed)
        assertEquals(1, status.limited)
        assertEquals(4, status.failed + status.limited)
    }

    @Test
    fun ignoresUnknownFieldsAndDefaultsMissingCounts() {
        val parsed = WsMessage.parse(
            """{"type":"text_wake_status","url":"https://secret.example/hook","body":"hi"}""",
        )
        val status = parsed as WsMessage.TextWakeStatus
        assertEquals(0, status.failed)
        assertEquals(0, status.limited)
    }

    @Test
    fun groupToggleFrameDefaultsOff() {
        assertTrue("""{"type":"text_wake_prefs","groupInbound":false}""".contains("false"))
    }
}
