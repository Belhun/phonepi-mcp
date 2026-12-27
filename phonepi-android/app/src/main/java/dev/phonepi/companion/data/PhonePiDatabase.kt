package dev.phonepi.companion.data

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase

@Database(
    entities = [
        SnippetEntity::class,
        MessageEntity::class,
        ActivityLogEntity::class,
        AuditEventEntity::class,
    ],
    version = 4,
    exportSchema = false,
)
abstract class PhonePiDatabase : RoomDatabase() {
    abstract fun snippetDao(): SnippetDao
    abstract fun messageDao(): MessageDao
    abstract fun activityLogDao(): ActivityLogDao
    abstract fun auditEventDao(): AuditEventDao

    companion object {
        @Volatile
        private var instance: PhonePiDatabase? = null

        private val MIGRATION_3_4 = object : androidx.room.migration.Migration(3, 4) {
            override fun migrate(db: androidx.sqlite.db.SupportSQLiteDatabase) {
                db.execSQL(
                    """
                    CREATE TABLE IF NOT EXISTS audit_events (
                        id TEXT NOT NULL PRIMARY KEY,
                        timestampMs INTEGER NOT NULL,
                        category TEXT NOT NULL,
                        action TEXT NOT NULL,
                        source TEXT NOT NULL,
                        stream TEXT,
                        oldValue TEXT,
                        newValue TEXT,
                        detailsJson TEXT NOT NULL,
                        foregroundApp TEXT,
                        syncedToServer INTEGER NOT NULL
                    )
                    """.trimIndent(),
                )
                db.execSQL("CREATE INDEX IF NOT EXISTS index_audit_events_timestampMs ON audit_events(timestampMs)")
                db.execSQL("CREATE INDEX IF NOT EXISTS index_audit_events_category ON audit_events(category)")
                db.execSQL("CREATE INDEX IF NOT EXISTS index_audit_events_source ON audit_events(source)")
                db.execSQL("CREATE INDEX IF NOT EXISTS index_audit_events_syncedToServer ON audit_events(syncedToServer)")
            }
        }

        fun get(context: Context): PhonePiDatabase =
            instance ?: synchronized(this) {
                instance ?: Room.databaseBuilder(
                    context.applicationContext,
                    PhonePiDatabase::class.java,
                    "phonepi.db",
                )
                    .addMigrations(MIGRATION_3_4)
                    .fallbackToDestructiveMigration(dropAllTables = true)
                    .build()
                    .also { instance = it }
            }
    }
}
