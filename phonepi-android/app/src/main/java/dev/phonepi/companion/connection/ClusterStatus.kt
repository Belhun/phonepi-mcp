package dev.phonepi.companion.connection

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import java.util.concurrent.TimeUnit

@Serializable
data class RemoteBridgeState(
    val installed: Boolean = false,
    val enabled: Boolean = false,
    val paired: Boolean = false,
    val connected: Boolean = false,
)

@Serializable
data class RemoteServerStatus(
    val id: String = "",
    val name: String = "",
    val role: String = "",
    val phoneConnected: Boolean = false,
    val up: Boolean = false,
    val textingOwner: String? = null,
    val version: String? = null,
    val bridge: RemoteBridgeState? = null,
)

data class ServerLiveStatus(
    val id: String,
    val healthy: Boolean,
    val phoneConnected: Boolean?,
    val textingOwner: String?,
    val role: String,
    val version: String?,
)

/**
 * Read-only cluster snapshot from a server's Tailscale Serve HTTP
 * (`/phonepi/cluster-status`). Uses the saved WS token. Never opens a
 * second WebSocket.
 */
object ClusterStatus {
    private val json = Json { ignoreUnknownKeys = true }
    private val client = OkHttpClient.Builder()
        .dns(TailscaleDns)
        .socketFactory(TailscaleSocketFactory())
        .protocols(listOf(Protocol.HTTP_1_1))
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.SECONDS)
        .callTimeout(8, TimeUnit.SECONDS)
        .build()

    fun probeAll(servers: List<ServerEntry>): List<ServerLiveStatus> =
        ServerList.ordered(servers).map { probeOne(it, servers) }

    fun probeOne(server: ServerEntry, all: List<ServerEntry>): ServerLiveStatus {
        val role = ServerList.roleLabel(all, server.id)
        val remote = fetch(server)
        if (remote != null) {
            return ServerLiveStatus(
                id = server.id,
                healthy = remote.up || remote.phoneConnected,
                phoneConnected = remote.phoneConnected,
                textingOwner = remote.textingOwner,
                role = remote.role.ifBlank { role },
                version = remote.version,
            )
        }
        return ServerLiveStatus(
            id = server.id,
            healthy = ServerProbe.probe(server),
            phoneConnected = null,
            textingOwner = null,
            role = role,
            version = null,
        )
    }

    private fun fetch(server: ServerEntry): RemoteServerStatus? {
        if (!AllowedHost.mayConnect(server.host, server.token)) return null
        val target = ConnectEndpoint.parse(server.host, server.port.toString())
        if (!AllowedHost.isAllowed(target.host)) return null
        val scheme = if (target.url.startsWith("wss://")) "https" else "http"
        val url = "$scheme://${AllowedHost.hostForUrl(target.host)}:${target.port}/phonepi/cluster-status"
        val built = try {
            Request.Builder().url(url).get().build()
        } catch (_: Exception) {
            return null
        }
        val request = withPhonePiAuthIfHostMatches(built, target.host, target.port, server.token)
            ?: return null
        return try {
            client.newCall(request).execute().use { response ->
                if (response.code == 401 || response.code == 403) return null
                if (response.code !in 200..299) return null
                val body = response.body?.string().orEmpty()
                json.decodeFromString(RemoteServerStatus.serializer(), body)
            }
        } catch (_: Exception) {
            null
        }
    }
}
