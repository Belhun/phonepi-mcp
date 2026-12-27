package dev.phonepi.companion.ui

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import dev.phonepi.companion.connection.SetupBus
import dev.phonepi.companion.connection.SetupLink

@Suppress("unused") // Launcher activity in AndroidManifest.xml
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        handleIntent(intent)
        setContent {
            MaterialTheme {
                Surface(modifier = Modifier.fillMaxSize()) {
                    var showAuditor by rememberSaveable { mutableStateOf(false) }
                    val setup by SetupBus.pending.collectAsState()
                    val saveableStateHolder = rememberSaveableStateHolder()
                    LaunchedEffect(setup) {
                        if (setup != null) showAuditor = false
                    }
                    if (showAuditor) {
                        AuditorScreen(onBack = { showAuditor = false })
                    } else {
                        saveableStateHolder.SaveableStateProvider("connect") {
                            ConnectScreen(onOpenAuditor = { showAuditor = true })
                        }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        val data = intent?.data?.toString() ?: return
        val target = SetupLink.parse(data) ?: return
        SetupBus.offer(target)
    }
}
