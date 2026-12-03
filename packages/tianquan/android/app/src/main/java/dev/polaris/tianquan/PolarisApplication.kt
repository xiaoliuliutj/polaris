package dev.polaris.tianquan

import android.app.Application
import dev.polaris.tianquan.data.AppPrefs
import dev.polaris.tianquan.net.DeviceClient
import dev.polaris.tianquan.net.PolarisClient

class PolarisApplication : Application() {
    lateinit var prefs: AppPrefs
        private set
    lateinit var client: PolarisClient
        private set
    lateinit var deviceClient: DeviceClient
        private set

    override fun onCreate() {
        super.onCreate()
        prefs = AppPrefs(this)
        client = PolarisClient(prefs)
        deviceClient = DeviceClient(this, prefs)
        if (prefs.deviceToken.isNotBlank()) deviceClient.start()
    }
}
