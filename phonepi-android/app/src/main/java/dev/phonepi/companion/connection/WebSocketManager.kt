package dev.phonepi.companion.connection

import android.util.Log
import dev.phonepi.companion.audit.SystemAuditManager
import dev.phonepi.companion.protocol.ToolRouter
import dev.phonepi.companion.protocol.WsMessage
import dev.phonepi.companion.log.ActivityLog
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit

private const val TAG = "PhonePiWS"

/**
 * Owns the OkHttp WebSocket, the message loop, keepalive replies, and reconnect.
 * The server drives ping; the app replies with a JSON pong, so OkHttp's own ping
 * is disabled to avoid two competing keepalives.
 */
class WebSocketManager(
    private val scope: CoroutineScope,
    private val router: ToolRouter,
    private val onConnected: (host: String, port: Int, wsToken: String) -> Unit = { _, _, _ -> },
) {
    private val client = OkHttpClient.Builder()
        .dns(TailscaleDns)
        .socketFactory(TailscaleSocketFactory())
        .protocols(listOf(Protocol.HTTP_1_1))
        .pingInterval(0, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.SECONDS)
        .build()

    private var socket: WebSocket? = null
    private var host = "127.0.0.1"
    private var port = 11041
    private var wsToken = ""
    private var lastUrl = "ws://127.0.0.1:11041/phonepi"
    private var attempt = 0
    @Volatile private var manualClose = false

    fun connect(host: String, port: Int, wsToken: String = "") {
        this.host = host
        this.port = port
        this.wsToken = wsToken
        manualClose = false
        attempt = 0
        open()
    }

    fun disconnect() {
        manualClose = true
        val closing = socket
        socket?.close(1000, "client disconnect")
        socket = null
        if (closing != null) SystemAuditManager.clearSyncSender(closing)
        SystemAuditManager.recordPhonePiAction(
            action = "connection",
            stream = "websocket",
            newValue = "manual_disconnect",
        )
        ConnectionController.update(ConnectionState.Disconnected)
    }

    private fun open() {
        ConnectionController.update(ConnectionState.Connecting)
        val target = ConnectEndpoint.parse(host, port.toString(), wsToken)
        this.host = target.host
        this.port = target.port
        this.lastUrl = target.url
        Log.i(TAG, "opening $lastUrl (sni=${target.host})")
        ActivityLog.logConnection("Connecting", lastUrl, "info")
        SystemAuditManager.recordPhonePiAction(
            action = "connection",
            stream = "websocket",
            newValue = "connecting",
            details = buildJsonObject { put("url", auditSafeUrl(lastUrl)) },
        )
        val request = Request.Builder().url(target.url).build()
        socket = client.newWebSocket(request, listener)
    }

    private val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            attempt = 0
            Log.i(TAG, "connected to $lastUrl")
            ActivityLog.logConnection("Connected", lastUrl, "success")
            SystemAuditManager.recordPhonePiAction(
                action = "connection",
                stream = "websocket",
                newValue = "connected",
            )
            SystemAuditManager.setSyncSender(webSocket) { payload -> webSocket.send(payload) }
            onConnected(host, port, wsToken)
            ConnectionController.update(ConnectionState.Connected)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            when (val msg = WsMessage.parse(text)) {
                is WsMessage.Ping -> webSocket.send("""{"type":"pong"}""")
                is WsMessage.Request -> scope.launch {
                    val res = router.dispatch(msg)
                    webSocket.send(res.toJson())
                    Log.d(TAG, "tool ${msg.tool} -> ${msg.requestId}")
                }
                is WsMessage.ServerError -> Log.w(TAG, "server error: ${msg.error}")
                is WsMessage.AuditAck -> SystemAuditManager.onAuditAck(msg.ids)
                is WsMessage.Unknown -> Log.v(TAG, "ignored frame type=${msg.type}")
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            Log.i(TAG, "closed: $code $reason")
            ActivityLog.logConnection("Disconnected", "code=$code $reason", "info")
            SystemAuditManager.clearSyncSender(webSocket)
            SystemAuditManager.recordPhonePiAction(
                action = "connection",
                stream = "websocket",
                newValue = "disconnected",
                details = buildJsonObject {
                    put("code", code)
                    put("reason", reason)
                },
            )
            if (!manualClose) scheduleReconnect()
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            Log.w(TAG, "failure: ${t.message}")
            ActivityLog.logConnection("Connection failed", t.message ?: "unknown", "error")
            SystemAuditManager.clearSyncSender(webSocket)
            SystemAuditManager.recordPhonePiAction(
                action = "connection",
                stream = "websocket",
                newValue = "failed",
                details = buildJsonObject { put("error", t.message ?: "unknown") },
            )
            if (!manualClose) scheduleReconnect()
        }
    }

    private fun scheduleReconnect() {
        if (attempt >= 10) {
            ConnectionController.update(ConnectionState.Failed("Could not reach server after $attempt attempts"))
            return
        }
        val delayMs = minOf(60_000L, 1_000L * (1L shl attempt.coerceAtMost(6)))
        attempt++
        ConnectionController.update(ConnectionState.Reconnecting(attempt))
        scope.launch {
            delay(delayMs)
            if (!manualClose) open()
        }
    }

    private fun auditSafeUrl(url: String): String = url.substringBefore("?")
}
