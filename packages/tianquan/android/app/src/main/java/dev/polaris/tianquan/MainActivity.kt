package dev.polaris.tianquan

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import dev.polaris.tianquan.ui.PolarisApp
import dev.polaris.tianquan.ui.PolarisTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            PolarisTheme {
                PolarisApp()
            }
        }
    }
}
