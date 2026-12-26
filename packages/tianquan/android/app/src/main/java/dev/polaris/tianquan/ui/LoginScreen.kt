package dev.polaris.tianquan.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.polaris.tianquan.net.PolarisClient
import kotlinx.coroutines.launch

@Composable
fun LoginScreen(
    defaultServer: String,
    defaultUsername: String,
    onLogin: (serverUrl: String, username: String, token: String) -> Unit,
    client: PolarisClient,
) {
    var server by remember { mutableStateOf(defaultServer) }
    var username by remember { mutableStateOf(defaultUsername) }
    var password by remember { mutableStateOf("") }
    var invite by remember { mutableStateOf("") }
    var isRegister by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val canSubmit = !loading && server.isNotBlank() && username.isNotBlank() && password.isNotBlank() &&
        (!isRegister || invite.isNotBlank())

    SystemStatusBarStyle(darkIcons = true)

    fun submit() {
        if (!canSubmit) return
        loading = true
        error = ""
        scope.launch {
            val base = server.trim().trimEnd('/')
            val result = if (isRegister) {
                client.register(base, username.trim(), password, invite.trim())
            } else {
                client.login(base, username.trim(), password)
            }
            loading = false
            result.onSuccess { onLogin(server, username, it.token) }
                .onFailure { error = it.message ?: if (isRegister) "注册失败" else "登录失败" }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(JarvisCanvas)
            .statusBarsPadding()
            .imePadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 18.dp, vertical = 24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        val cardShape = RoundedCornerShape(16.dp)
        Column(
            Modifier
                .fillMaxWidth()
                .clip(cardShape)
                .background(JarvisCard)
                .border(1.dp, JarvisLine, cardShape)
                .padding(18.dp),
        ) {
            Text(if (isRegister) "注册 Polaris 账号" else "登录 Jarvis", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = JarvisText)
            Spacer(Modifier.height(6.dp))
            HintText(if (isRegister) "用邀请码注册天枢（Polaris 云端服务）账号。" else "账号 + 密码登录天枢（Polaris 云端服务）。")
            Spacer(Modifier.height(4.dp))
            DialogField(
                "服务器地址",
                server,
                { server = it },
                placeholder = "http://8.133.190.117",
            )
            DialogField(
                "账号",
                username,
                { username = it },
                placeholder = "账号唯一",
            )
            if (isRegister) {
                DialogField(
                    "邀请码",
                    invite,
                    { invite = it },
                    placeholder = "管理员发的邀请码",
                )
            }
            Column(Modifier.fillMaxWidth().padding(bottom = 10.dp)) {
                Text("密码", fontSize = 12.sp, color = JarvisMuted)
                Spacer(Modifier.height(5.dp))
                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    placeholder = { Text("密码", color = Color(0xFFA8B0AA), fontSize = 14.sp) },
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(9.dp),
                    textStyle = TextStyle(fontSize = 14.sp, color = JarvisText),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedContainerColor = JarvisCanvas,
                        unfocusedContainerColor = JarvisCanvas,
                        focusedBorderColor = JarvisGreenSoft,
                        unfocusedBorderColor = JarvisLine,
                    ),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { submit() }),
                )
            }
            if (error.isNotBlank()) {
                Text(error, color = JarvisDanger, fontSize = 12.sp)
                Spacer(Modifier.height(6.dp))
            }
            PrimaryButton(
                text = when {
                    loading -> if (isRegister) "注册中…" else "登录中…"
                    isRegister -> "注册并登录"
                    else -> "登录"
                },
                enabled = canSubmit,
                onClick = { submit() },
                modifier = Modifier.fillMaxWidth(),
            )
            Spacer(Modifier.height(10.dp))
            Text(
                if (isRegister) "已有账号？去登录" else "有邀请码？去注册",
                fontSize = 12.5.sp,
                color = JarvisGreenSoft,
                modifier = Modifier.fillMaxWidth().clickable {
                    isRegister = !isRegister
                    error = ""
                },
                textAlign = TextAlign.Center,
            )
        }
    }
}
