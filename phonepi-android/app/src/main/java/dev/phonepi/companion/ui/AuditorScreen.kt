package dev.phonepi.companion.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.activity.ComponentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import dev.phonepi.companion.audit.AuditCategory
import dev.phonepi.companion.audit.AuditEvent
import dev.phonepi.companion.audit.AuditMonitorId
import dev.phonepi.companion.audit.SystemAuditManager
import dev.phonepi.companion.connection.ConnectionController
import dev.phonepi.companion.connection.ConnectionState
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

private enum class AuditorFilter(val label: String) {
    ALL("All"),
    VOLUME("Volume & Audio"),
    PHONEPI("PhonePi"),
    SETTINGS("Settings"),
    CONNECTIVITY("Connectivity"),
}

@Composable
fun AuditorScreen(onBack: () -> Unit) {
    BackHandler(onBack = onBack)
    val context = LocalContext.current
    val lifecycleOwner = (context as ComponentActivity)
    val scope = rememberCoroutineScope()
    val monitors by SystemAuditManager.monitorState.collectAsState()
    val events by SystemAuditManager.observeRecent(250).collectAsState(initial = emptyList())
    val connection by ConnectionController.state.collectAsState()
    var filter by remember { mutableStateOf(AuditorFilter.ALL) }
    var refreshKey by remember { mutableIntStateOf(0) }
    val usageGranted = remember(refreshKey) { SystemAuditManager.usageAccessGranted() }
    val timeFormat = remember { DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.MEDIUM) }

    val bluetoothLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { refreshKey++ }

    DisposableEffect(lifecycleOwner) {
        SystemAuditManager.onAuditorUiVisible(context)
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) refreshKey++
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            SystemAuditManager.onAuditorUiHidden()
        }
    }

    val visible = events.filter { event ->
        when (filter) {
            AuditorFilter.ALL -> true
            AuditorFilter.VOLUME -> event.category in AuditCategory.VOLUME_AND_AUDIO
            AuditorFilter.PHONEPI -> event.category == AuditCategory.PHONEPI_ACTION
            AuditorFilter.SETTINGS -> event.category == AuditCategory.SETTINGS || event.category == AuditCategory.DND
            AuditorFilter.CONNECTIVITY -> event.category == AuditCategory.CONNECTIVITY
        }
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(0.dp),
    ) {
        item {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 24.dp, vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                OutlinedButton(onClick = onBack) { Text("Back") }
                Text("Auditor", style = MaterialTheme.typography.headlineSmall)
                Text(
                    if (connection is ConnectionState.Connected || monitors.any { it.running }) {
                        "Watching now. Connect PhonePi to keep the Auditor running in the background."
                    } else {
                        "Connect PhonePi to keep the Auditor running in the background."
                    },
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    "Android lets PhonePi see that volume, audio mode, DND, or routing changed. " +
                        "It does not name the other app that made the change, and it cannot intercept " +
                        "another app's private internals without root. Usage Access only adds the " +
                        "current foreground package as extra context.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text("Monitors", style = MaterialTheme.typography.titleMedium)
                monitors.forEach { monitor ->
                    MonitorToggleRow(
                        title = monitor.title,
                        description = monitor.description,
                        enabled = monitor.enabled,
                        running = monitor.running,
                        onToggle = { enabled ->
                            if (enabled &&
                                monitor.id == AuditMonitorId.CONNECTIVITY_AUDIO &&
                                Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                                ContextCompat.checkSelfPermission(
                                    context,
                                    Manifest.permission.BLUETOOTH_CONNECT,
                                ) != PackageManager.PERMISSION_GRANTED
                            ) {
                                bluetoothLauncher.launch(Manifest.permission.BLUETOOTH_CONNECT)
                            }
                            SystemAuditManager.setMonitorEnabled(monitor.id, enabled)
                        },
                    )
                }
                Text("Usage Access", style = MaterialTheme.typography.titleMedium)
                Text(
                    if (usageGranted) {
                        "Usage Access is on. Events can include the foreground app package."
                    } else {
                        "Usage Access is optional. Grant it if you want the foreground app name on each event. PhonePi still works without it."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (!usageGranted) {
                    OutlinedButton(onClick = {
                        context.startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
                    }) {
                        Text("Grant Usage Access")
                    }
                }
                OutlinedButton(onClick = {
                    scope.launch {
                        val file = SystemAuditManager.exportJsonl() ?: return@launch
                        val uri = FileProvider.getUriForFile(
                            context,
                            "${context.packageName}.auditfiles",
                            file,
                        )
                        val share = Intent(Intent.ACTION_SEND).apply {
                            type = "application/jsonl"
                            putExtra(Intent.EXTRA_STREAM, uri)
                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        }
                        context.startActivity(Intent.createChooser(share, "Export audit log"))
                    }
                }) {
                    Text("Export JSONL")
                }
                Text("Recent events", style = MaterialTheme.typography.titleMedium)
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    AuditorFilter.entries.forEach { option ->
                        FilterChip(
                            selected = filter == option,
                            onClick = { filter = option },
                            label = { Text(option.label) },
                        )
                    }
                }
            }
        }

        if (visible.isEmpty()) {
            item {
                Text(
                    "No audit events yet. Volume keys, calls, and PhonePi tools will show here.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 24.dp, vertical = 8.dp),
                )
            }
        } else {
            items(visible, key = { it.id }) { event ->
                AuditEventRow(event, timeFormat)
                HorizontalDivider(modifier = Modifier.padding(horizontal = 24.dp))
            }
        }
    }
}

@Composable
private fun MonitorToggleRow(
    title: String,
    description: String,
    enabled: Boolean,
    running: Boolean,
    onToggle: (Boolean) -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .toggleable(
                value = enabled,
                role = Role.Switch,
                onValueChange = onToggle,
            ),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f).padding(end = 12.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            Text(
                description,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                if (running) "Running" else if (enabled) "Enabled" else "Off",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Switch(checked = enabled, onCheckedChange = null)
    }
}

@Composable
private fun AuditEventRow(event: AuditEvent, timeFormat: DateFormat) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 24.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = event.action,
                style = MaterialTheme.typography.bodyLarge,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = timeFormat.format(Date(event.timestampMs)),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Text(
            text = listOfNotNull(
                event.category,
                event.source,
                event.stream,
                event.foregroundApp,
            ).joinToString(" · "),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.primary,
        )
        val diff = when {
            event.oldValue != null || event.newValue != null ->
                "${event.oldValue ?: "—"} → ${event.newValue ?: "—"}"
            else -> null
        }
        if (diff != null) {
            Text(diff, style = MaterialTheme.typography.bodyMedium)
        }
    }
}
