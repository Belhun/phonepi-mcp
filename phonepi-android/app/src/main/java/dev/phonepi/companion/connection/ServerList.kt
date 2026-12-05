package dev.phonepi.companion.connection

import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

/**
 * One saved PhonePi server. [primary] marks the server auto-failover tries first.
 * The token is stored the same way the 0.3.2 single-host token was (app-private prefs).
 */
@Serializable
data class ServerEntry(
    val id: String,
    val name: String,
    val host: String,
    val port: Int,
    val token: String = "",
    val primary: Boolean = false,
) {
    fun label(): String = "$name ($host:$port)"
}

object ServerList {
    const val HP_ID = "hp"
    const val DELL_ID = "dell"
    const val BOX_ID = "box"
    const val HP_HOST = "hp1.tailcbcc46.ts.net"
    const val DELL_HOST = "dell-mini-pc.tailcbcc46.ts.net"
    const val BOX_HOST = "grokbot-box.tailcbcc46.ts.net"
    const val SERVE_PORT = 443

    private val json = Json { ignoreUnknownKeys = true }

    fun encode(servers: List<ServerEntry>): String =
        json.encodeToString(ListSerializer(ServerEntry.serializer()), servers)

    fun decode(raw: String?): List<ServerEntry>? {
        if (raw.isNullOrBlank()) return null
        return runCatching {
            json.decodeFromString(ListSerializer(ServerEntry.serializer()), raw)
        }.getOrNull()
    }

    /**
     * 0.3.2 → 0.3.3 seed, extended in 0.3.8 with Dell.
     * Failover order is HP (primary) > Dell (standby) > Box (fallback).
     * Box is the host the app already used, or the box Serve name.
     */
    fun seed(last: ConnectionPrefs.Endpoint?): List<ServerEntry> {
        val token = last?.wsToken.orEmpty()
        val lastHost = last?.host?.let { TailscaleNet.canonicalHost(it) }.orEmpty()
        val usable = last != null &&
            lastHost.isNotBlank() &&
            !lastHost.equals(HP_HOST, ignoreCase = true) &&
            !lastHost.equals(DELL_HOST, ignoreCase = true) &&
            lastHost != ConnectionPrefs.DEFAULT_HOST
        val boxHost = if (usable) lastHost else BOX_HOST
        val boxPort = if (usable) last!!.port else SERVE_PORT
        return listOf(
            ServerEntry(HP_ID, "HP", HP_HOST, SERVE_PORT, token, primary = true),
            ServerEntry(DELL_ID, "Dell", DELL_HOST, SERVE_PORT, token, primary = false),
            ServerEntry(BOX_ID, "Box", boxHost, boxPort, token, primary = false),
        )
    }

    /** Insert Dell after HP when an older 2-server list is loaded. */
    fun withDell(servers: List<ServerEntry>): List<ServerEntry> {
        if (servers.any { it.id == DELL_ID || sameHost(it.host, DELL_HOST) }) return servers
        val token = servers.firstOrNull { it.token.isNotBlank() }?.token.orEmpty()
        val dell = ServerEntry(DELL_ID, "Dell", DELL_HOST, SERVE_PORT, token, primary = false)
        val hpIdx = servers.indexOfFirst { it.id == HP_ID }
        return if (hpIdx >= 0) {
            servers.take(hpIdx + 1) + dell + servers.drop(hpIdx + 1)
        } else {
            listOf(dell) + servers
        }
    }

    /** Primary first, then the rest in saved order. This is the failover order. */
    fun ordered(servers: List<ServerEntry>): List<ServerEntry> {
        val primary = servers.firstOrNull { it.primary } ?: servers.firstOrNull() ?: return emptyList()
        return listOf(primary) + servers.filter { it.id != primary.id }
    }

    /** HP is primary, last is fallback, anything between is standby. */
    fun roleLabel(servers: List<ServerEntry>, id: String): String {
        val list = ordered(servers)
        val index = list.indexOfFirst { it.id == id }
        return when {
            index < 0 -> "unknown"
            index == 0 -> "primary"
            index == list.lastIndex -> "fallback"
            else -> "standby"
        }
    }

    fun sameHost(a: String, b: String): Boolean =
        TailscaleNet.canonicalHost(a).equals(TailscaleNet.canonicalHost(b), ignoreCase = true)

    /**
     * Add or update a server from a setup link or the Connect form.
     * A blank [token] keeps the existing token for that host. [borrowSharedToken]
     * (Connect form only) may copy a token from another saved server. Deep links
     * must pass false so a new host never inherits the saved secret. A link token
     * on a new host is refused unless that host is on the pinned tailnet.
     * Hosts outside this tailnet / Tailscale IPs / loopback are rejected.
     * [makePrimary] demotes the others.
     */
    fun upsert(
        servers: List<ServerEntry>,
        name: String?,
        host: String,
        port: Int,
        token: String?,
        makePrimary: Boolean,
        borrowSharedToken: Boolean = false,
    ): Pair<List<ServerEntry>, ServerEntry> {
        val cleanHost = TailscaleNet.canonicalHost(host)
        val savedHosts = servers.map { it.host }
        if (!AllowedHost.isAllowed(cleanHost, savedHosts = savedHosts)) {
            throw DisallowedPhonePiHostException(cleanHost)
        }
        val existing = servers.firstOrNull { sameHost(it.host, cleanHost) }
        val fallbackToken =
            if (borrowSharedToken) servers.firstOrNull { it.token.isNotBlank() }?.token.orEmpty()
            else ""
        val newToken = token?.trim().orEmpty()
        if (!borrowSharedToken && existing == null && newToken.isNotEmpty() &&
            !AllowedHost.isOnPinnedTailnet(cleanHost, savedHosts = savedHosts)
        ) {
            throw LinkTokenNotOnTailnetException(cleanHost)
        }
        val entry = if (existing != null) {
            existing.copy(
                name = name?.trim()?.takeIf { it.isNotEmpty() } ?: existing.name,
                port = port,
                token = newToken.ifEmpty { existing.token.ifEmpty { fallbackToken } },
                primary = existing.primary || makePrimary,
            )
        } else {
            ServerEntry(
                id = uniqueId(servers, cleanHost),
                name = name?.trim()?.takeIf { it.isNotEmpty() } ?: shortName(cleanHost),
                host = cleanHost,
                port = port,
                token = newToken.ifEmpty { fallbackToken },
                primary = makePrimary || servers.isEmpty(),
            )
        }
        var out = if (existing != null) {
            servers.map { if (it.id == existing.id) entry else it }
        } else {
            servers + entry
        }
        if (makePrimary) out = out.map { it.copy(primary = it.id == entry.id) }
        // A token given explicitly also fills servers that never had one.
        if (newToken.isNotEmpty()) {
            out = out.map { if (it.token.isBlank()) it.copy(token = newToken) else it }
        }
        return out to out.first { it.id == entry.id }
    }

    private fun shortName(host: String): String = host.substringBefore('.').ifEmpty { host }

    private fun uniqueId(servers: List<ServerEntry>, host: String): String {
        val base = shortName(host).lowercase().filter { it.isLetterOrDigit() || it == '-' }.ifEmpty { "server" }
        var id = base
        var n = 2
        while (servers.any { it.id == id }) {
            id = "$base-$n"
            n += 1
        }
        return id
    }
}
