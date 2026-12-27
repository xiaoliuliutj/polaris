package dev.polaris.tianquan.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.BarChart
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.GridView
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.polaris.tianquan.data.AppPrefs
import dev.polaris.tianquan.data.ChatMessage
import dev.polaris.tianquan.data.MessageAttachment
import dev.polaris.tianquan.net.PolarisClient
import org.json.JSONObject

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun MainScreen(
    client: PolarisClient,
    prefs: AppPrefs,
    messages: List<ChatMessage>,
    connected: Boolean,
    assistantName: String,
    owner: Boolean,
    mood: Double,
    moodSpecial: String,
    running: RunState?,
    subagentActive: Set<String>,
    approval: JSONObject?,
    hasMore: Boolean,
    loadingOlder: Boolean,
    onLoadOlder: suspend () -> Unit,
    tab: String,
    onTabChange: (String) -> Unit,
    unread: Int,
    onSend: (String, List<MessageAttachment>) -> Unit,
    onInterrupt: () -> Unit,
    onRefresh: suspend () -> Unit,
    contextInfo: JSONObject?,
    onRefreshContext: () -> Unit,
    onSessionSwitched: () -> Unit,
    onAssistantNameChange: (String) -> Unit,
    onApprovalDecision: (Boolean) -> Unit,
    onReconnect: () -> Unit,
    onSendTestNotification: () -> Unit,
    onLogout: () -> Unit,
) {
    var appsSub by remember { mutableStateOf<String?>(null) }
    var settingsSub by remember { mutableStateOf<String?>(null) }
    var showPersona by remember { mutableStateOf(false) }
    // 输入法弹起时隐藏底部导航：否则导航栏占的高度被键盘盖住，输入栏和键盘之间会空出一条
    val imeVisible = WindowInsets.isImeVisible

    SystemStatusBarStyle(darkIcons = tab != "chat")

    Column(Modifier.fillMaxSize().background(JarvisCanvas)) {
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when (tab) {
                "chat" -> ChatScreen(
                    client = client,
                    messages = messages,
                    connected = connected,
                    assistantName = assistantName,
                    owner = owner,
                    mood = mood,
                    moodSpecial = moodSpecial,
                    running = running,
                    subagentActive = subagentActive,
                    approval = approval,
                    hasMore = hasMore,
                    loadingOlder = loadingOlder,
                    onLoadOlder = onLoadOlder,
                    onSend = onSend,
                    onInterrupt = onInterrupt,
                    onRefresh = onRefresh,
                    contextInfo = contextInfo,
                    onRefreshContext = onRefreshContext,
                    onSessionSwitched = onSessionSwitched,
                    onOpenPersona = { showPersona = true },
                    onApprovalDecision = onApprovalDecision,
                )
                "apps" -> when (appsSub) {
                    "schedule" -> ScheduleScreen(client) { appsSub = null }
                    "cron" -> CronScreen(client) { appsSub = null }
                    "ledger" -> LedgerScreen(client) { appsSub = null }
                    "tasks" -> TasksScreen(client) { appsSub = null }
                    else -> AppsScreen { appsSub = it }
                }
                "usage" -> UsageScreen(client)
                "settings" -> when (settingsSub) {
                    "tools" -> ToolsScreen(client) { settingsSub = null }
                    else -> SettingsScreen(
                        client = client,
                        prefs = prefs,
                        connected = connected,
                        owner = owner,
                        assistantName = assistantName,
                        onAssistantNameChange = onAssistantNameChange,
                        onOpenTools = { settingsSub = "tools" },
                        onOpenPersona = { showPersona = true },
                        onReconnect = onReconnect,
                        onLogout = onLogout,
                        onSendTestNotification = onSendTestNotification,
                    )
                }
            }
        }
        if (!imeVisible) {
            BottomNav(tab, unread) { selected ->
                onTabChange(selected)
                if (selected == "apps") appsSub = null
                if (selected == "settings") settingsSub = null
            }
        }
    }

    if (showPersona) {
        PersonaDialog(client) { showPersona = false }
    }
}

@Composable
private fun BottomNav(tab: String, unread: Int, onSelect: (String) -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .background(JarvisCard)
            .windowInsetsPadding(WindowInsets.navigationBars),
    ) {
        HorizontalDivider(color = JarvisLine, thickness = 1.dp)
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 5.dp),
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            NavItem("会话", Icons.Outlined.ChatBubbleOutline, tab == "chat", badge = unread) { onSelect("chat") }
            NavItem("应用", Icons.Outlined.GridView, tab == "apps") { onSelect("apps") }
            NavItem("用量", Icons.Outlined.BarChart, tab == "usage") { onSelect("usage") }
            NavItem("设置", Icons.Outlined.Settings, tab == "settings") { onSelect("settings") }
        }
    }
}

@Composable
private fun RowScope.NavItem(label: String, icon: ImageVector, selected: Boolean, badge: Int = 0, onClick: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Column(
        modifier = Modifier
            .weight(1f)
            .height(48.dp)
            .clip(shape)
            .clickable(onClick = onClick),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Box(Modifier.width(42.dp).height(25.dp)) {
            Box(
                Modifier
                    .fillMaxSize()
                    .clip(RoundedCornerShape(9.dp))
                    .background(if (selected) Color(0x17123B2F) else Color.Transparent),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    icon,
                    contentDescription = label,
                    tint = if (selected) JarvisGreen else JarvisNavInactive,
                    modifier = Modifier.size(19.dp),
                )
            }
            if (badge > 0) {
                Box(
                    Modifier
                        .align(Alignment.TopEnd)
                        .offset(x = 4.dp, y = (-4).dp)
                        .clip(CircleShape)
                        .background(JarvisDanger)
                        .padding(horizontal = 4.dp, vertical = 1.dp),
                ) {
                    Text(
                        if (badge > 99) "99+" else badge.toString(),
                        color = Color.White,
                        fontSize = 8.sp,
                        lineHeight = 10.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }
        }
        Spacer(Modifier.height(2.dp))
        Text(
            label,
            fontSize = 10.5.sp,
            lineHeight = 12.sp,
            color = if (selected) JarvisGreen else JarvisNavInactive,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
        )
    }
}
