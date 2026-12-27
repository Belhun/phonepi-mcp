package dev.phonepi.companion.audit

import android.content.BroadcastReceiver
import android.content.Context
import android.content.IntentFilter
import androidx.core.content.ContextCompat

internal fun Context.registerAuditReceiver(
    receiver: BroadcastReceiver,
    filter: IntentFilter,
) {
    ContextCompat.registerReceiver(
        this,
        receiver,
        filter,
        ContextCompat.RECEIVER_EXPORTED,
    )
}

internal fun Context.unregisterAuditReceiver(receiver: BroadcastReceiver) {
    try {
        unregisterReceiver(receiver)
    } catch (_: Exception) {
    }
}
