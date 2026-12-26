# Polaris 天权（Android 原生）

Kotlin + Jetpack Compose 原生 App，不是 WebView 套壳。

## 当前能力

- 登录页：天枢地址 / 账号 / 密码
- 底部导航：会话 / 任务 / 日程 / 审批 / 设置
- 会话页：消息列表、输入、流式 `text.delta`、工具状态、连接状态
- `PolarisClient`：REST 登录 + OkHttp WebSocket（认证、chat.send、会话同步、断线重连）
- 设置页：设备配对（生成配对码，由控制端批准）、权限申请、退出登录
- `DeviceClient`：作为执行设备连接 `/ws/device`，处理
  - `android.location`（定位）
  - `android.sms.list/search/read`（只读短信）
  - `android.alarm.set`（系统闹钟）
  - `android.notify`（本地通知）
- `NotifyService`：前台服务（常驻通知、DeviceClient、客户端 WS、delivery/task 通知、开机拉起）
- 本地缓存：SharedPreferences（令牌 + 最近消息 JSON）；后续可换 Room，UI 不感知

## 构建

需要 Android SDK 35 + JDK 17+：

```bash
cd packages/tianquan/android
./gradlew assembleDebug
```

产物：`app/build/outputs/apk/debug/app-debug.apk`。工程含 Gradle wrapper（8.10.2），AGP 8.7.3 + Kotlin 2.0.21；已在 Android SDK 35（build-tools 35.0.0）+ JDK 21 下编译通过。

## 配置

1. 手机与天枢在同一网络；
2. 首次启动填天枢地址，例如 `http://192.168.1.10:17780`；
3. 用 `node packages/tianquan/cli.mjs setup/login` 创建的账号登录；
4. 设置页点「配对本机为执行设备」，把配对码在控制端（PC Web / CLI）输入：
   ```bash
   node packages/tianquan/cli.mjs pair <配对码>
   ```
5. 授予定位 / 短信 / 通知权限后，Tianji/Tianshu 即可路由 `android.*` 工具到本机。

## 已知限制

- 未用 Room；消息缓存是 JSON 字符串。
- 未实现 APK 自更新与安装引导。
- 已编译通过，尚未在真机安装验证。
- 应用前台时仍可能收到服务通知（尚未做前后台去重）。

## 下一步

1. Room 消息缓存 + 分页
2. 文件上传/下载 UI
3. APK 更新（下载 + sha256 + 安装 Intent）
4. 通知前后台去重
