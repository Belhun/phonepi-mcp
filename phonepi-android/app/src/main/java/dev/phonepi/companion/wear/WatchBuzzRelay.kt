package dev.phonepi.companion.wear

import android.content.Context
import android.util.Log
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.Wearable
import kotlinx.coroutines.tasks.await

/**
 * Phone → watch MessageClient relay. The watch app must advertise
 * [WearPaths.WEAR_CAPABILITY]. This does not start a foreground service.
 */
object WatchBuzzRelay {
    private const val TAG = "PhonePiWear"

    suspend fun send(context: Context, buzz: WatchBuzz): WatchBuzzSendResult {
        val app = context.applicationContext
        val connected = runCatching {
            Wearable.getNodeClient(app).connectedNodes.await()
        }.getOrElse {
            Log.i(TAG, "watch node list failed: ${it.javaClass.simpleName}")
            return WatchBuzzSendResult.Failed("Could not list connected watches.")
        }
        val capable = runCatching {
            Wearable.getCapabilityClient(app)
                .getCapability(WearPaths.WEAR_CAPABILITY, CapabilityClient.FILTER_REACHABLE)
                .await()
                .nodes
        }.getOrElse {
            Log.i(TAG, "watch capability failed: ${it.javaClass.simpleName}")
            return WatchBuzzSendResult.Failed("Could not see the watch app.")
        }
        val target = WatchBuzzProtocol.select(
            connected.map { WatchNodeRef(it.id, it.isNearby) },
            capable.map { it.id }.toSet(),
        )
        if (target is WatchTarget.Unavailable) {
            Log.i(TAG, "watch buzz not sent")
            return WatchBuzzSendResult.Failed(target.message)
        }
        val nodeIds = (target as WatchTarget.Ready).nodeIds
        val payload = buzz.encode()
        if (payload.size > 2048) {
            return WatchBuzzSendResult.Failed("Buzz payload is too large.")
        }
        var sent = 0
        for (nodeId in nodeIds) {
            val ok = runCatching {
                Wearable.getMessageClient(app)
                    .sendMessage(nodeId, WearPaths.VIBRATE, payload)
                    .await()
            }.isSuccess
            if (ok) sent += 1
        }
        if (sent == 0) {
            Log.i(TAG, "watch buzz delivery failed")
            return WatchBuzzSendResult.Failed("Could not reach the watch.")
        }
        Log.i(TAG, "watch buzz pattern=${buzz.pattern} nodes=$sent")
        return WatchBuzzSendResult.Sent(sent, buzz.pattern, buzz.intensity)
    }
}

fun watchVibrateTool(context: Context): dev.phonepi.companion.tools.WatchVibrateTool =
    dev.phonepi.companion.tools.WatchVibrateTool { buzz -> WatchBuzzRelay.send(context, buzz) }
