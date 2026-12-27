package dev.polaris.tianquan

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import dev.polaris.tianquan.ui.PolarisApp
import dev.polaris.tianquan.ui.PolarisTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        (application as PolarisApplication).foregroundActivity = this
        handlePermissionIntent(intent)
        setContent {
            PolarisTheme {
                PolarisApp()
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handlePermissionIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        (application as PolarisApplication).foregroundActivity = this
    }

    override fun onPause() {
        super.onPause()
        val app = application as PolarisApplication
        if (app.foregroundActivity === this) app.foregroundActivity = null
    }

    /** 点权限请求通知进来：取出要请求的权限类型并弹系统授权框 */
    private fun handlePermissionIntent(intent: Intent?) {
        val kind = intent?.getStringExtra(PermissionHelper.EXTRA_PERMISSION_REQUEST) ?: return
        intent.removeExtra(PermissionHelper.EXTRA_PERMISSION_REQUEST)
        requestPolarisPermissions(kind)
    }

    /** 申请执行设备用到的运行时权限（定位 / 短信） */
    fun requestPolarisPermissions(kind: String) {
        val perms = when (kind) {
            PermissionHelper.REQ_LOCATION -> arrayOf(
                Manifest.permission.ACCESS_FINE_LOCATION,
                Manifest.permission.ACCESS_COARSE_LOCATION,
            )
            PermissionHelper.REQ_SMS -> arrayOf(
                Manifest.permission.READ_SMS,
                Manifest.permission.RECEIVE_SMS,
            )
            else -> return
        }
        val missing = perms.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) return
        ActivityCompat.requestPermissions(this, missing.toTypedArray(), 9000 + (kind.hashCode() and 0xff))
    }
}
