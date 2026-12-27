package dev.phonepi.companion.audit

import android.content.Context
import dev.phonepi.companion.data.AuditEventDao
import dev.phonepi.companion.data.AuditEventEntity
import dev.phonepi.companion.data.PhonePiDatabase
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import java.io.File

class AuditStore(context: Context) {
    private val appContext = context.applicationContext
    private val dao: AuditEventDao = PhonePiDatabase.get(appContext).auditEventDao()

    fun observeRecent(limit: Int = 200): Flow<List<AuditEvent>> =
        dao.observeRecent(limit).map { rows -> rows.map { it.toEvent() } }

    suspend fun insert(event: AuditEvent) {
        val redacted = event.copy(detailsJson = AuditRedactor.redactJson(event.detailsJson))
        dao.insert(AuditEventEntity.fromEvent(redacted))
        prune()
    }

    suspend fun query(query: AuditQuery): List<AuditEvent> {
        val q = query.clamped()
        return dao.query(q.sinceMs, q.category, q.source, q.limit).map { it.toEvent() }
    }

    suspend fun unsynced(limit: Int = 50): List<AuditEvent> =
        dao.unsynced(limit).map { it.toEvent() }

    suspend fun markSynced(ids: List<String>) {
        if (ids.isNotEmpty()) dao.markSynced(ids)
    }

    suspend fun exportJsonl(): File {
        val file = File(appContext.filesDir, "audit-export.jsonl")
        val lines = dao.getRecent(AuditRetention.MAX_EVENTS)
            .asReversed()
            .joinToString("\n") { it.toEvent().toJsonLine() }
        file.writeText(if (lines.isEmpty()) "" else "$lines\n")
        return file
    }

    private suspend fun prune() {
        dao.deleteOlderThan(AuditRetention.cutoffMs())
        val excess = AuditRetention.excessCount(dao.count())
        if (excess > 0) dao.deleteOldest(excess)
    }
}
