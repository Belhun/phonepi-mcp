package dev.phonepi.companion.data

import androidx.room.Dao
import androidx.room.Entity
import androidx.room.Index
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import dev.phonepi.companion.audit.AuditEvent
import kotlinx.coroutines.flow.Flow

@Entity(
    tableName = "audit_events",
    indices = [
        Index("timestampMs"),
        Index("category"),
        Index("source"),
        Index("syncedToServer"),
    ],
)
data class AuditEventEntity(
    @PrimaryKey val id: String,
    val timestampMs: Long,
    val category: String,
    val action: String,
    val source: String,
    val stream: String?,
    val oldValue: String?,
    val newValue: String?,
    val detailsJson: String,
    val foregroundApp: String?,
    val syncedToServer: Boolean,
) {
    fun toEvent(): AuditEvent = AuditEvent(
        id = id,
        timestampMs = timestampMs,
        category = category,
        action = action,
        source = source,
        stream = stream,
        oldValue = oldValue,
        newValue = newValue,
        detailsJson = detailsJson,
        foregroundApp = foregroundApp,
        syncedToServer = syncedToServer,
    )

    companion object {
        fun fromEvent(event: AuditEvent): AuditEventEntity = AuditEventEntity(
            id = event.id,
            timestampMs = event.timestampMs,
            category = event.category,
            action = event.action,
            source = event.source,
            stream = event.stream,
            oldValue = event.oldValue,
            newValue = event.newValue,
            detailsJson = event.detailsJson,
            foregroundApp = event.foregroundApp,
            syncedToServer = event.syncedToServer,
        )
    }
}

@Dao
interface AuditEventDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insert(entry: AuditEventEntity)

    @Query("SELECT * FROM audit_events ORDER BY timestampMs DESC LIMIT :limit")
    fun observeRecent(limit: Int): Flow<List<AuditEventEntity>>

    @Query("SELECT * FROM audit_events ORDER BY timestampMs DESC LIMIT :limit")
    suspend fun getRecent(limit: Int): List<AuditEventEntity>

    @Query(
        """
        SELECT * FROM audit_events
        WHERE (:sinceMs IS NULL OR timestampMs >= :sinceMs)
          AND (:category IS NULL OR category = :category)
          AND (:source IS NULL OR source = :source)
        ORDER BY timestampMs DESC
        LIMIT :limit
        """,
    )
    suspend fun query(
        sinceMs: Long?,
        category: String?,
        source: String?,
        limit: Int,
    ): List<AuditEventEntity>

    @Query("SELECT * FROM audit_events WHERE syncedToServer = 0 ORDER BY timestampMs ASC LIMIT :limit")
    suspend fun unsynced(limit: Int): List<AuditEventEntity>

    @Query("UPDATE audit_events SET syncedToServer = 1 WHERE id IN (:ids)")
    suspend fun markSynced(ids: List<String>)

    @Query("DELETE FROM audit_events WHERE timestampMs < :cutoffMs")
    suspend fun deleteOlderThan(cutoffMs: Long): Int

    @Query("SELECT COUNT(*) FROM audit_events")
    suspend fun count(): Int

    @Query(
        """
        DELETE FROM audit_events WHERE id IN (
            SELECT id FROM audit_events ORDER BY timestampMs ASC LIMIT :excess
        )
        """,
    )
    suspend fun deleteOldest(excess: Int): Int

    @Query("DELETE FROM audit_events")
    suspend fun clearAll()
}
