package dev.phonepi.companion.receiver

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import dev.phonepi.companion.audit.SystemAuditManager
import dev.phonepi.companion.util.NotificationHelper
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

class TimerReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val label = intent.getStringExtra(EXTRA_LABEL) ?: "Timer finished"
        SystemAuditManager.recordPhonePiAction(
            action = "local_trigger",
            stream = "timer_receiver",
            newValue = label,
            details = buildJsonObject { put("label", label) },
        )
        NotificationHelper.post(
            context = context,
            id = intent.getIntExtra(EXTRA_NOTIF_ID, 9001),
            channelId = NotificationHelper.CHANNEL_TIMER,
            title = "Timer done",
            body = label,
            priorityHigh = true,
        )
    }

    companion object {
        const val EXTRA_LABEL = "label"
        const val EXTRA_NOTIF_ID = "notif_id"
    }
}
