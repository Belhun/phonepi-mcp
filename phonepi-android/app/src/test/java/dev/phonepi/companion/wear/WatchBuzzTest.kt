package dev.phonepi.companion.wear

import dev.phonepi.companion.tools.WatchVibrateTool
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WatchBuzzTest {
    @Test
    fun defaultsStaySilentAndOmitSecrets() {
        val parsed = WatchBuzzProtocol.parse(JsonObject(emptyMap())) as WatchBuzzParse.Ok
        assertEquals("double_pulse", parsed.buzz.pattern)
        assertEquals("medium", parsed.buzz.intensity)
        assertEquals("Grok Bot", parsed.buzz.title)
        assertEquals("Hey, look at your watch", parsed.buzz.body)
        val payload = String(parsed.buzz.encode(), Charsets.UTF_8)
        assertFalse(payload.contains("token"))
        assertFalse(payload.contains("sound"))
        assertFalse(payload.contains("timings"))
        assertTrue(payload.contains("/").not())
        assertEquals(WatchBuzzProtocol.PATH, WearPaths.VIBRATE)
    }

    @Test
    fun labelFillsBodyWhenBodyIsOmitted() {
        val parsed = WatchBuzzProtocol.parse(
            buildJsonObject {
                put("pattern", "double")
                put("intensity", "HIGH")
                put("title", "Chief of Staff")
                put("label", "Stand up")
            },
        ) as WatchBuzzParse.Ok
        assertEquals("double_pulse", parsed.buzz.pattern)
        assertEquals("high", parsed.buzz.intensity)
        assertEquals("Chief of Staff", parsed.buzz.title)
        assertEquals("Stand up", parsed.buzz.body)
    }

    @Test
    fun bodyWinsOverLabel() {
        val parsed = WatchBuzzProtocol.parse(
            buildJsonObject {
                put("body", "Look at your watch")
                put("label", "ignored")
            },
        ) as WatchBuzzParse.Ok
        assertEquals("Look at your watch", parsed.buzz.body)
    }

    @Test
    fun rejectsUnsafeOrUnknownFields() {
        assertTrue(errorOf(buildJsonObject { put("pattern", "siren") }).contains("pattern"))
        assertTrue(errorOf(buildJsonObject { put("token", "nope") }).contains("secret"))
        assertTrue(errorOf(buildJsonObject { put("timings", "0,5000") }).contains("unknown argument"))
        assertTrue(errorOf(buildJsonObject { put("body", "https://example.com") }).contains("links"))
        assertTrue(errorOf(buildJsonObject { put("title", "send the password") }).contains("credentials"))
        assertTrue(errorOf(buildJsonObject { put("body", "x".repeat(241)) }).contains("240"))
        val number = JsonObject(mapOf("intensity" to JsonPrimitive(9)))
        assertTrue(errorOf(number).contains("intensity"))
    }

    @Test
    fun nodeSelectionExplainsAMissingWatch() {
        val none = WatchBuzzProtocol.select(emptyList(), emptySet())
        assertTrue(none is WatchTarget.Unavailable)
        assertTrue((none as WatchTarget.Unavailable).message.contains("No watch"))

        val installedMissing = WatchBuzzProtocol.select(
            listOf(WatchNodeRef("watch-1", nearby = true)),
            emptySet(),
        )
        assertTrue((installedMissing as WatchTarget.Unavailable).message.contains("not installed"))

        val nearby = WatchBuzzProtocol.select(
            listOf(
                WatchNodeRef("far", nearby = false),
                WatchNodeRef("near", nearby = true),
            ),
            setOf("far", "near"),
        ) as WatchTarget.Ready
        assertEquals(listOf("near"), nearby.nodeIds)

        val either = WatchBuzzProtocol.select(
            listOf(WatchNodeRef("b", nearby = false), WatchNodeRef("a", nearby = false)),
            setOf("a", "b"),
        ) as WatchTarget.Ready
        assertEquals(listOf("a", "b"), either.nodeIds)
    }

    @Test
    fun toolRelaysANormalizedBuzzAndHidesTheBody() = runBlocking {
        var seen: WatchBuzz? = null
        val tool = WatchVibrateTool { buzz ->
            seen = buzz
            WatchBuzzSendResult.Sent(1, buzz.pattern, buzz.intensity)
        }
        val data = tool.handle(buildJsonObject { put("body", "Stand up") })
        assertEquals("success", data["status"]!!.jsonPrimitive.content)
        val sent = checkNotNull(seen)
        assertEquals("Stand up", sent.body)
        assertEquals("Grok Bot", sent.title)
        assertFalse(data.containsKey("body"))
        assertFalse(data.containsKey("title"))
        assertEquals(false, data["sound"]!!.jsonPrimitive.content.toBoolean())
        assertEquals(1, data["nodes"]!!.jsonPrimitive.content.toInt())
        assertEquals("requested", data["card"]!!.jsonPrimitive.content)
    }

    @Test
    fun toolDoesNotRelayARejectedBuzz() = runBlocking {
        var called = false
        val tool = WatchVibrateTool {
            called = true
            WatchBuzzSendResult.Sent(1, "short", "low")
        }
        val data = tool.handle(buildJsonObject { put("pattern", "siren") })
        assertEquals("error", data["status"]!!.jsonPrimitive.content)
        assertFalse(called)
        val missing = tool.handle(JsonObject(emptyMap()))
        assertEquals("success", missing["status"]!!.jsonPrimitive.content)
    }

    @Test
    fun toolReportsWhenNoWatchIsConnected() = runBlocking {
        val tool = WatchVibrateTool {
            WatchBuzzSendResult.Failed(WatchBuzzProtocol.NO_WATCH)
        }
        val data = tool.handle(JsonObject(emptyMap()))
        assertEquals("error", data["status"]!!.jsonPrimitive.content)
        assertTrue(data["error"]!!.jsonPrimitive.content.contains("No watch"))
    }

    private fun errorOf(params: JsonObject): String {
        val parsed = WatchBuzzProtocol.parse(params)
        assertTrue(parsed is WatchBuzzParse.Err)
        return (parsed as WatchBuzzParse.Err).message
    }
}
