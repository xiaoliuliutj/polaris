# Polaris 天权（Android 原生）

Kotlin + Jetpack Compose 原生 App，不是 WebView 套壳。

## 当前骨架

- 登录页：天枢地址 / 账号 / 密码
- 会话页：消息列表、输入、流式 `text.delta`、工具状态、连接状态
- `PolarisClient`：REST 登录 + OkHttp WebSocket（认证、chat.send、会话同步、断线重连）
- `NotifyService`：前台服务骨架（通知渠道、常驻通知、开机拉起）
- 本地缓存：SharedPreferences（令牌 + 最近消息 JSON）；后续可换 Room，UI 不感知

## 构建

需要 Android Studio / Android SDK 35 + JDK 17：

```bash
cd packages/tianquan/android
./gradlew assembleDebug
```

> 当前仓库的开发机没有 Android SDK，因此本目录未在 CI 编译；代码按 AGP 8.7.3 + Kotlin 2.0.21 编写。

## 配置

1. 手机与天枢在同一网络；
2. 首次启动填天枢地址，例如 `http://192.168.1.10:17780`；
3. 用 `node packages/tianquan/cli.mjs setup/login` 创建的账号登录。

## 下一步

1. 把 WebSocket 常驻逻辑迁入 `NotifyService`（进程被杀仍可收通知）
2. Room 消息缓存 + 分页
3. 任务页 / 审批弹窗 / 设备页
4. 原生工具：定位、短信、闹钟、APK 更新（移植 Jarvis `AlarmHelper/LocationHelper/SmsHelper/InstallResultReceiver`）
