package dev.phonepi.wear

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class WatchBuzzTest {
    @Test
    fun payloadDefaultsToASilentGrokBotCard() {
        val parsed = WatchBuzzProtocol.parsePayload("{}") as WatchBuzzParse.Ok
        assertEquals("double_pulse", parsed.buzz.pattern)
        assertEquals("medium", parsed.buzz.intensity)
        assertEquals("Grok Bot", parsed.buzz.title)
        assertEquals("Hey, look at your watch", parsed.buzz.body)
        assertEquals("/phonewatch/vibrate", WearPaths.VIBRATE)
    }

    @Test
    fun phonePayloadRoundTripShowsTheMessage() {
        val parsed = WatchBuzzProtocol.parsePayload(
            """{"pattern":"short","intensity":"low","title":"Chief of Staff","body":"Stand up"}""",
        ) as WatchBuzzParse.Ok
        assertEquals("short", parsed.buzz.pattern)
        assertEquals("low", parsed.buzz.intensity)
        assertEquals("Chief of Staff", parsed.buzz.title)
        assertEquals("Stand up", parsed.buzz.body)
    }

    @Test
    fun labelIsTheCardWhenBodyIsMissing() {
        val parsed = WatchBuzzProtocol.parsePayload(
            """{"pattern":"double-pulse","label":"Look now"}""",
        ) as WatchBuzzParse.Ok
        assertEquals("double_pulse", parsed.buzz.pattern)
        assertEquals("Look now", parsed.buzz.body)
    }

    @Test
    fun rejectsRawTimingsSecretsAndLinks() {
        assertTrue(errorOf("""{"timings":[0,10000]}""").contains("unknown argument"))
        assertTrue(errorOf("""{"token":"nope"}""").contains("secret"))
        assertTrue(errorOf("""{"pattern":"siren"}""").contains("pattern"))
        assertTrue(errorOf("""{"body":"https://example.com"}""").contains("links"))
        assertTrue(errorOf("""{"title":"your password"}""").contains("credentials"))
        assertTrue(errorOf("[]").contains("JSON object"))
        assertTrue(errorOf("x".repeat(2049)).contains("too large"))
    }

    @Test
    fun waveformIsFiniteAndSilentDeliveryNeverPlaysSound() {
        val wave = WatchBuzzProtocol.wave("double_pulse", "high")
        assertEquals(-1, wave.repeat)
        assertArrayEquals(longArrayOf(0, 150, 120, 150), wave.timings)
        assertArrayEquals(intArrayOf(0, 255, 0, 255), wave.amplitudes)
        val short = WatchBuzzProtocol.wave("short", "low")
        assertArrayEquals(longArrayOf(0, 90), short.timings)
        assertArrayEquals(intArrayOf(0, 80), short.amplitudes)
        val long = WatchBuzzProtocol.wave("long", "medium")
        assertArrayEquals(longArrayOf(0, 400), long.timings)
        assertEquals(160, long.amplitudes[1])

        for (hasVibrator in listOf(true, false)) {
            for (canNotify in listOf(true, false)) {
                val plan = WatchBuzzProtocol.delivery(hasVibrator, canNotify)
                assertFalse(plan.sound)
                if (hasVibrator) {
                    assertTrue(plan.haptic)
                    assertFalse(plan.cardVibrates)
                    assertEquals(canNotify, plan.card)
                } else if (canNotify) {
                    assertFalse(plan.haptic)
                    assertTrue(plan.card)
                    assertTrue(plan.cardVibrates)
                } else {
                    assertFalse(plan.haptic)
                    assertFalse(plan.card)
                }
            }
        }
    }

    @Test
    fun manifestListensForTheBuzzAndDoesNotUseAForegroundService() {
        val xml = File("src/main/AndroidManifest.xml").readText()
        assertTrue(xml.contains("android.permission.VIBRATE"))
        assertTrue(xml.contains("android.permission.POST_NOTIFICATIONS"))
        assertTrue(xml.contains("""pathPrefix="/phonewatch""""))
        assertTrue(xml.contains(".PhoneWatchActivity"))
        assertTrue(xml.contains(".WearDataListenerService"))
        assertFalse(xml.contains("foregroundServiceType"))
        assertFalse(xml.contains("FOREGROUND_SERVICE"))
        val activity = activityBlock(xml, ".PhoneWatchActivity")
        assertTrue(activity.contains("android.intent.action.MAIN"))
        assertTrue(activity.contains("android:exported=\"true\""))
    }

    private fun errorOf(payload: String): String {
        val parsed = WatchBuzzProtocol.parsePayload(payload)
        assertTrue(parsed is WatchBuzzParse.Err)
        return (parsed as WatchBuzzParse.Err).message
    }

    private fun activityBlock(xml: String, name: String): String {
        val start = xml.indexOf("""android:name="$name"""")
        assertTrue(start >= 0)
        val open = xml.lastIndexOf("<activity", start)
        val end = xml.indexOf("</activity>", start)
        assertTrue(end > open)
        return xml.substring(open, end)
    }
}
