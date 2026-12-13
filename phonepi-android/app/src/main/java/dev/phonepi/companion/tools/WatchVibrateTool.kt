package dev.phonepi.companion.tools

import dev.phonepi.companion.wear.WatchBuzz
import dev.phonepi.companion.wear.WatchBuzzParse
import dev.phonepi.companion.wear.WatchBuzzProtocol
import dev.phonepi.companion.wear.WatchBuzzSendResult
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.put

class WatchVibrateTool(
    private val send: suspend (WatchBuzz) -> WatchBuzzSendResult,
) : ToolHandler {
    override val name = WatchBuzzProtocol.COMMAND

    override suspend fun handle(params: JsonObject): JsonObject {
        when (val parsed = WatchBuzzProtocol.parse(params)) {
            is WatchBuzzParse.Err -> return toolError(parsed.message)
            is WatchBuzzParse.Ok -> {
                val result = runCatching { send(parsed.buzz) }.getOrElse {
                    WatchBuzzSendResult.Failed("Could not reach the watch.")
                }
                return when (result) {
                    is WatchBuzzSendResult.Failed -> toolError(result.message)
                    is WatchBuzzSendResult.Sent -> success {
                        put("pattern", result.pattern)
                        put("intensity", result.intensity)
                        put("nodes", result.nodes)
                        put("sound", false)
                        put("card", "requested")
                    }
                }
            }
        }
    }
}
