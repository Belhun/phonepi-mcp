package dev.phonepi.wear

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.wear.compose.material3.Button
import androidx.wear.compose.material3.MaterialTheme
import androidx.wear.compose.material3.Text

/** On-wrist check. Test buzz stays on the watch and does not call the server. */
class PhoneWatchActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                PhoneWatchScreen()
            }
        }
    }
}

@Composable
private fun PhoneWatchScreen() {
    val context = LocalContext.current
    var phone by remember { mutableStateOf("Checking phone…") }
    var status by remember { mutableStateOf("Silent. No sound.") }
    val buzz = {
        val parsed = WatchBuzzProtocol.parsePayload("")
        if (parsed is WatchBuzzParse.Ok) {
            status = SilentBuzz.play(context, parsed.buzz).message
        }
    }
    val permission = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { buzz() }
    LaunchedEffect(Unit) {
        phone = WearPhoneClient.connectionLabel(context)
    }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 16.dp, vertical = 20.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text("PhoneWatch", style = MaterialTheme.typography.titleSmall)
        Text(phone, style = MaterialTheme.typography.bodySmall)
        Text(status, style = MaterialTheme.typography.bodySmall)
        Button(
            onClick = {
                val needsPermission = Build.VERSION.SDK_INT >= 33 &&
                    ContextCompat.checkSelfPermission(
                        context,
                        Manifest.permission.POST_NOTIFICATIONS,
                    ) != PackageManager.PERMISSION_GRANTED
                if (needsPermission) {
                    permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                } else {
                    buzz()
                }
            },
        ) { Text("Test buzz") }
    }
}
