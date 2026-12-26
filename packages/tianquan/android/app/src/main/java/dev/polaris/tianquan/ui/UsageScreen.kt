package dev.polaris.tianquan.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.polaris.tianquan.net.PolarisClient
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.net.URLEncoder
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.ZoneId
import java.time.temporal.TemporalAdjusters

private fun weekdayName(d: LocalDate): String = when (d.dayOfWeek) {
    DayOfWeek.MONDAY -> "周一"
    DayOfWeek.TUESDAY -> "周二"
    DayOfWeek.WEDNESDAY -> "周三"
    DayOfWeek.THURSDAY -> "周四"
    DayOfWeek.FRIDAY -> "周五"
    DayOfWeek.SATURDAY -> "周六"
    DayOfWeek.SUNDAY -> "周日"
}

private fun parseDateKey(text: String): LocalDate? =
    runCatching { LocalDate.parse(text.trim(), java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd")) }.getOrNull()

@Composable
fun UsageScreen(client: PolarisClient) {
    val scope = rememberCoroutineScope()
    val zone = remember { ZoneId.systemDefault() }
    val today = remember { LocalDate.now() }
    val weekStart = remember { today.with(TemporalAdjusters.previousOrSame(DayOfWeek.MONDAY)) }

    var granularity by remember { mutableStateOf(2) } // 0 今天 1 本周 2 本月 3 全量 4 自定义
    var fromDate by remember { mutableStateOf(today.withDayOfMonth(1)) }
    var toDate by remember { mutableStateOf(today) }
    var fromText by remember { mutableStateOf(localDateKey(today.withDayOfMonth(1))) }
    var toText by remember { mutableStateOf(localDateKey(today)) }

    var summary by remember { mutableStateOf<JSONObject?>(null) }
    var error by remember { mutableStateOf("") }

    var pricingOpen by remember { mutableStateOf(false) }
    var priceInput by remember { mutableStateOf("") }
    var priceOutput by remember { mutableStateOf("") }
    var priceCacheRead by remember { mutableStateOf("") }
    var priceCacheWrite by remember { mutableStateOf("") }
    var priceCurrency by remember { mutableStateOf("CNY") }
    var priceStatus by remember { mutableStateOf("") }
    var pricingLoaded by remember { mutableStateOf(false) }

    var detailsOpen by remember { mutableStateOf(false) }
    var detailMessages by remember { mutableStateOf<List<JSONObject>>(emptyList()) }
    var detailLoaded by remember { mutableStateOf(false) }
    var detailError by remember { mutableStateOf("") }
    var detailMore by remember { mutableStateOf(false) }
    var openTurnId by remember { mutableStateOf<String?>(null) }
    val callRecords = remember { mutableStateMapOf<String, List<JSONObject>>() }
    val callLoading = remember { mutableStateMapOf<String, Boolean>() }
    val callError = remember { mutableStateMapOf<String, String>() }

    fun applyPricing(obj: JSONObject?) {
        val p = obj ?: return
        priceInput = p.optDouble("input", 0.0).let { if (it == it.toLong().toDouble()) it.toLong().toString() else it.toString() }
        priceOutput = p.optDouble("output", 0.0).let { if (it == it.toLong().toDouble()) it.toLong().toString() else it.toString() }
        priceCacheRead = p.optDouble("cacheRead", 0.0).let { if (it == it.toLong().toDouble()) it.toLong().toString() else it.toString() }
        priceCacheWrite = p.optDouble("cacheWrite", 0.0).let { if (it == it.toLong().toDouble()) it.toLong().toString() else it.toString() }
        priceCurrency = p.optString("currency", "CNY").ifBlank { "CNY" }
        pricingLoaded = true
    }

    LaunchedEffect(Unit) {
        client.getJson("/api/v1/usage/pricing").onSuccess { applyPricing(it.optJSONObject("pricing")) }
    }

    fun rangeQueries(): Pair<String, String> {
        val fromIso = fromDate.atStartOfDay(zone).toInstant().toString()
        val toIso = toDate.plusDays(1).atStartOfDay(zone).toInstant().toString()
        return URLEncoder.encode(fromIso, "UTF-8") to URLEncoder.encode(toIso, "UTF-8")
    }

    fun loadSummary() {
        val (f, t) = rangeQueries()
        scope.launch {
            client.getJson("/api/v1/usage/summary?from=$f&to=$t&messageLimit=20")
                .onSuccess {
                    summary = it.optJSONObject("summary")
                    error = ""
                    if (!pricingLoaded) applyPricing(summary?.optJSONObject("pricing"))
                }
                .onFailure { error = it.message ?: "加载失败" }
        }
    }

    fun loadDetails() {
        val (f, t) = rangeQueries()
        scope.launch {
            client.getJson("/api/v1/usage/messages?from=$f&to=$t&limit=20")
                .onSuccess {
                    detailMessages = it.optJSONArray("messages")?.objects() ?: emptyList()
                    detailMore = it.optBoolean("hasMore")
                    detailLoaded = true
                    detailError = ""
                }
                .onFailure {
                    detailError = it.message ?: "加载失败"
                    detailLoaded = true
                }
        }
    }

    fun applyGranularity(g: Int) {
        granularity = g
        val (f, t) = when (g) {
            0 -> today to today
            1 -> weekStart to today
            2 -> today.withDayOfMonth(1) to today
            else -> LocalDate.of(2000, 1, 1) to today
        }
        fromDate = f
        toDate = t
        fromText = localDateKey(f)
        toText = localDateKey(t)
    }

    LaunchedEffect(granularity, fromDate, toDate) {
        loadSummary()
        if (detailsOpen) {
            detailLoaded = false
            loadDetails()
        }
    }

    fun periodLabel(): String = when (granularity) {
        3 -> "全部数据"
        0 -> "${fromDate.year}年${fromDate.monthValue}月${fromDate.dayOfMonth}日 ${weekdayName(fromDate)}"
        1 -> "本周 ${fromDate.monthValue}月${fromDate.dayOfMonth}日 - ${toDate.monthValue}月${toDate.dayOfMonth}日"
        2 -> "本月 ${fromDate.year}年${fromDate.monthValue}月1日 - ${toDate.monthValue}月${toDate.dayOfMonth}日"
        else -> "${fromDate.year}.${fromDate.monthValue}.${fromDate.dayOfMonth} - ${toDate.year}.${toDate.monthValue}.${toDate.dayOfMonth}"
    }

    Column(
        Modifier
            .fillMaxSize()
            .background(JarvisCanvas)
            .statusBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 12.dp),
    ) {
        PageHead(title = "用量")
        Spacer(Modifier.height(10.dp))
        Segmented(
            options = listOf("今天", "本周", "本月", "全量"),
            selected = if (granularity <= 3) granularity else -1,
            onSelect = { applyGranularity(it) },
        )
        Spacer(Modifier.height(8.dp))
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            DateInput(fromText, Modifier.weight(1f)) { text ->
                fromText = text
                parseDateKey(text)?.let { d ->
                    fromDate = d
                    if (granularity <= 3) granularity = 4
                }
            }
            Text("–", fontSize = 12.sp, color = JarvisMuted)
            DateInput(toText, Modifier.weight(1f)) { text ->
                toText = text
                parseDateKey(text)?.let { d ->
                    toDate = d
                    if (granularity <= 3) granularity = 4
                }
            }
        }
        Spacer(Modifier.height(8.dp))
        Text(periodLabel(), fontSize = 12.5.sp, color = JarvisMuted, modifier = Modifier.padding(horizontal = 2.dp))
        Spacer(Modifier.height(10.dp))
        if (error.isNotBlank()) HintText("加载失败：$error", error = true)

        val s = summary
        val currency = s?.optJSONObject("pricing")?.optString("currency") ?: priceCurrency
        val totalTokens = when (s) {
            null -> 0
            else -> s.optInt("inputTokens") + s.optInt("outputTokens") + s.optInt("cacheReadTokens") + s.optInt("cacheWriteTokens")
        }
        val cards = listOf(
            "对话轮数" to (if (s != null) formatTokenExact(s.optInt("messageTotal")) else "—"),
            "LLM 调用" to (if (s != null) formatTokenExact(s.optInt("llmCalls")) else "—"),
            "输入 Token" to (if (s != null) formatTokenExact(s.optInt("inputTokens")) else "—"),
            "输出 Token" to (if (s != null) formatTokenExact(s.optInt("outputTokens")) else "—"),
            "缓存读 Token" to (if (s != null) formatTokenExact(s.optInt("cacheReadTokens")) else "—"),
            "总 Token" to (if (s != null) formatTokenExact(totalTokens) else "—"),
            "估算费用" to (if (s != null && s.has("estimatedCost")) formatCost(s.optDouble("estimatedCost"), currency) else "—"),
        )
        Column(verticalArrangement = Arrangement.spacedBy(9.dp)) {
            cards.chunked(2).forEach { rowCards ->
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(9.dp)) {
                    rowCards.forEach { (label, value) ->
                        StatCard(label, value, Modifier.weight(1f))
                    }
                    if (rowCards.size == 1) Spacer(Modifier.weight(1f))
                }
            }
        }
        if (s != null) {
            val parts = mutableListOf<String>()
            parts.add("活跃 ${s.optInt("activeDays")} 天")
            val latency = s.optLong("avgLatencyMs", 0)
            parts.add("平均耗时 " + when {
                latency >= 60000 -> "%.1f 分钟".format(latency / 60000.0)
                latency >= 1000 -> "%.1f 秒".format(latency / 1000.0)
                else -> "$latency ms"
            })
            if (s.optInt("cacheWriteTokens", 0) > 0) parts.add("缓存写 ${formatTokens(s.optInt("cacheWriteTokens"))}")
            if (s.optInt("errors", 0) > 0) parts.add("失败 ${s.optInt("errors")} 次")
            val gen = formatTime(s.optString("generatedAt"))
            if (gen.isNotBlank()) parts.add("统计截至 $gen")
            parts.add(if (s.optJSONObject("pricing") != null || pricingLoaded) "费用按价格表估算" else "未配置价格")
            Text(parts.joinToString(" · "), fontSize = 11.5.sp, lineHeight = 18.sp, color = JarvisMuted, modifier = Modifier.padding(top = 8.dp))
        }

        // 价格设置（折叠）
        Spacer(Modifier.height(12.dp))
        val pricingShape = RoundedCornerShape(12.dp)
        Column(
            Modifier
                .fillMaxWidth()
                .clip(pricingShape)
                .background(JarvisCard)
                .border(1.dp, JarvisLine, pricingShape)
                .padding(horizontal = 12.dp),
        ) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable {
                        pricingOpen = !pricingOpen
                        if (pricingOpen && !pricingLoaded) {
                            scope.launch {
                                client.getJson("/api/v1/usage/pricing").onSuccess { applyPricing(it.optJSONObject("pricing")) }
                            }
                        }
                    }
                    .padding(vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("价格设置（每 1M token）", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = JarvisMuted)
                Spacer(Modifier.weight(1f))
                Text(if (pricingOpen) "▾" else "▸", fontSize = 12.sp, color = JarvisMuted)
            }
            if (pricingOpen) {
                Box(Modifier.fillMaxWidth().height(1.dp).background(JarvisLine))
                Spacer(Modifier.height(10.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    SmallPriceField("输入", priceInput, { priceInput = it }, Modifier.weight(1f))
                    SmallPriceField("输出", priceOutput, { priceOutput = it }, Modifier.weight(1f))
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    SmallPriceField("缓存读", priceCacheRead, { priceCacheRead = it }, Modifier.weight(1f))
                    SmallPriceField("缓存写", priceCacheWrite, { priceCacheWrite = it }, Modifier.weight(1f))
                }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text("货币", fontSize = 11.sp, color = JarvisMuted, modifier = Modifier.width(48.dp))
                    Segmented(
                        options = listOf("USD", "CNY"),
                        selected = if (priceCurrency == "CNY") 1 else 0,
                        onSelect = { priceCurrency = if (it == 1) "CNY" else "USD" },
                    )
                }
                Spacer(Modifier.height(8.dp))
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    PrimaryButton("保存价格", enabled = true, onClick = {
                        priceStatus = "保存中…"
                        scope.launch {
                            val body = JSONObject()
                                .put("input", priceInput.trim().toDoubleOrNull() ?: 0.0)
                                .put("output", priceOutput.trim().toDoubleOrNull() ?: 0.0)
                                .put("cacheRead", priceCacheRead.trim().toDoubleOrNull() ?: 0.0)
                                .put("cacheWrite", priceCacheWrite.trim().toDoubleOrNull() ?: 0.0)
                                .put("currency", priceCurrency)
                            client.putJson("/api/v1/usage/pricing", body)
                                .onSuccess {
                                    priceStatus = "已保存"
                                    pricingLoaded = false
                                    loadSummary()
                                }
                                .onFailure { priceStatus = "保存失败：${it.message}" }
                        }
                    })
                    Spacer(Modifier.width(8.dp))
                    Text(priceStatus, fontSize = 11.sp, color = JarvisMuted)
                }
                Spacer(Modifier.height(4.dp))
                Text("单价按每 1M token 填；不填按 0 计。费用只是估算，以实际账单为准。", fontSize = 10.5.sp, lineHeight = 16.sp, color = JarvisMuted)
                Spacer(Modifier.height(10.dp))
            }
        }

        // 按模型
        SectionTitle("按模型")
        val byModel = s?.optJSONObject("byModel")
        val models = if (byModel != null) {
            byModel.keys().asSequence().mapNotNull { key ->
                val v = byModel.optJSONObject(key) ?: return@mapNotNull null
                val tokens = v.optInt("inputTokens") + v.optInt("outputTokens") + v.optInt("cacheReadTokens") + v.optInt("cacheWriteTokens")
                Triple(key, tokens, v.optInt("calls"))
            }.sortedByDescending { it.second }.take(8).toList()
        } else emptyList()
        if (s == null) {
            EmptyNote(if (error.isNotBlank()) "加载失败：$error" else "正在加载用量…")
        } else if (models.isEmpty()) {
            EmptyNote("这个时间段还没有调用记录")
        } else {
            val max = models.maxOf { it.second }.coerceAtLeast(1)
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                models.forEach { (name, tokens, _) ->
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            name,
                            fontSize = 12.sp,
                            color = JarvisMuted,
                            modifier = Modifier.width(96.dp),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val trackShape = RoundedCornerShape(999.dp)
                        Box(Modifier.weight(1f).height(9.dp).clip(trackShape).background(Color(0xFFECE9DF))) {
                            Box(
                                Modifier
                                    .fillMaxWidth((tokens.toFloat() / max).coerceIn(0.04f, 1f))
                                    .height(9.dp)
                                    .clip(trackShape)
                                    .background(JarvisGreenSoft),
                            )
                        }
                        Spacer(Modifier.width(8.dp))
                        Text("${formatTokens(tokens)} tok", fontSize = 11.sp, color = JarvisMuted, modifier = Modifier.width(78.dp), textAlign = TextAlign.End)
                    }
                }
            }
        }

        // 对话明细
        Row(
            Modifier.fillMaxWidth().padding(top = 16.dp, bottom = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("对话明细", fontSize = 12.sp, color = JarvisMuted, fontWeight = FontWeight.SemiBold)
            val total = s?.optInt("messageTotal") ?: 0
            if (total > 0) {
                Spacer(Modifier.width(6.dp))
                Text("（$total）", fontSize = 12.sp, color = JarvisMuted)
            }
            Spacer(Modifier.weight(1f))
            GhostButton(
                if (detailsOpen) "收起" else "查看详情",
                compact = true,
                onClick = {
                    detailsOpen = !detailsOpen
                    if (detailsOpen && !detailLoaded) loadDetails()
                },
            )
        }
        if (detailsOpen) {
            if (!detailLoaded) {
                EmptyNote("正在加载对话明细…")
            } else if (detailError.isNotBlank()) {
                EmptyNote("对话明细加载失败：$detailError")
            } else if (detailMessages.isEmpty()) {
                EmptyNote("这个时间段还没有消息")
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    detailMessages.forEach { msg ->
                        UsageMessageCard(
                            msg = msg,
                            currency = s?.optJSONObject("pricing")?.optString("currency") ?: priceCurrency,
                            expanded = openTurnId == msg.str("turnId"),
                            records = callRecords[msg.str("turnId")],
                            loading = callLoading[msg.str("turnId")] == true,
                            loadError = callError[msg.str("turnId")].orEmpty(),
                            onToggle = {
                                val turnId = msg.str("turnId")
                                openTurnId = if (openTurnId == turnId) null else turnId
                                if (openTurnId == turnId && turnId.isNotBlank() && turnId !in callRecords && callLoading[turnId] != true) {
                                    callLoading[turnId] = true
                                    scope.launch {
                                        client.getJson("/api/v1/usage/message?turnId=${URLEncoder.encode(turnId, "UTF-8")}")
                                            .onSuccess {
                                                callRecords[turnId] = it.optJSONArray("records")?.objects() ?: emptyList()
                                                callError.remove(turnId)
                                            }
                                            .onFailure { callError[turnId] = it.message ?: "加载失败" }
                                        callLoading.remove(turnId)
                                    }
                                }
                            },
                        )
                    }
                    if (detailMore) {
                        Text("上滑加载更早的对话", fontSize = 11.sp, color = JarvisMuted, textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(top = 10.dp))
                    }
                }
            }
        }
        Spacer(Modifier.height(18.dp))
    }
}

@Composable
private fun DateInput(value: String, modifier: Modifier = Modifier, onChange: (String) -> Unit) {
    val shape = RoundedCornerShape(10.dp)
    Box(
        modifier
            .clip(shape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, shape)
            .padding(horizontal = 9.dp, vertical = 7.dp),
    ) {
        androidx.compose.foundation.text.BasicTextField(
            value = value,
            onValueChange = onChange,
            singleLine = true,
            textStyle = androidx.compose.ui.text.TextStyle(fontSize = 13.sp, color = JarvisText),
            cursorBrush = androidx.compose.ui.graphics.SolidColor(JarvisGreenSoft),
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun SmallPriceField(label: String, value: String, onChange: (String) -> Unit, modifier: Modifier = Modifier) {
    Column(modifier.padding(bottom = 8.dp)) {
        Text(label, fontSize = 11.sp, color = JarvisMuted)
        Spacer(Modifier.height(3.dp))
        val shape = RoundedCornerShape(8.dp)
        Box(
            Modifier
                .fillMaxWidth()
                .clip(shape)
                .background(JarvisCanvas)
                .border(1.dp, JarvisLine, shape)
                .padding(horizontal = 8.dp, vertical = 6.dp),
        ) {
            androidx.compose.foundation.text.BasicTextField(
                value = value,
                onValueChange = onChange,
                singleLine = true,
                textStyle = androidx.compose.ui.text.TextStyle(fontSize = 12.sp, color = JarvisText),
                cursorBrush = androidx.compose.ui.graphics.SolidColor(JarvisGreenSoft),
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
private fun UsageMessageCard(
    msg: JSONObject,
    currency: String,
    expanded: Boolean,
    records: List<JSONObject>?,
    loading: Boolean,
    loadError: String,
    onToggle: () -> Unit,
) {
    val shape = RoundedCornerShape(12.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(JarvisCard)
            .border(1.dp, JarvisLine, shape),
    ) {
        Row(
            Modifier.fillMaxWidth().clickable(onClick = onToggle).padding(horizontal = 12.dp, vertical = 11.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    msg.str("preview").ifBlank { "对话（无预览）" },
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = JarvisText,
                    lineHeight = 18.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(3.dp))
                Text(
                    "${formatTime(msg.optString("firstTs"))} · ${formatTokenExact(msg.optInt("calls"))} 次调用 · ${formatTokenExact(msg.optInt("totalTokens"))} tok",
                    fontSize = 11.sp,
                    color = JarvisMuted,
                )
            }
            Spacer(Modifier.width(8.dp))
            Text(if (expanded) "▾" else "▸", fontSize = 12.sp, color = JarvisMuted)
        }
        if (expanded) {
            Box(Modifier.fillMaxWidth().height(1.dp).background(JarvisLine))
            Column(Modifier.fillMaxWidth().padding(start = 10.dp, end = 10.dp, top = 8.dp, bottom = 10.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TokenChip("输入 ${formatTokens(msg.optInt("inputTokens"))}")
                    TokenChip("输出 ${formatTokens(msg.optInt("outputTokens"))}")
                    TokenChip("缓存读 ${formatTokens(msg.optInt("cacheReadTokens"))}")
                }
                Spacer(Modifier.height(4.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TokenChip("缓存写 ${formatTokens(msg.optInt("cacheWriteTokens"))}")
                    TokenChip("总 ${formatTokens(msg.optInt("totalTokens"))}")
                    if (msg.has("estimatedCost")) TokenChip("≈ ${formatCost(msg.optDouble("estimatedCost"), currency)}")
                }
                Spacer(Modifier.height(6.dp))
                when {
                    msg.optString("level") == "turn" -> {
                        Text(
                            "历史对话按整轮汇总，共 ${formatTokenExact(msg.optInt("legacyTurns"))} 轮",
                            fontSize = 11.5.sp,
                            color = JarvisMuted,
                        )
                    }
                    loading -> EmptyNote("正在加载本次消息的 LLM 调用…")
                    loadError.isNotBlank() -> EmptyNote("加载失败：$loadError")
                    records == null -> EmptyNote("正在加载…")
                    records.isEmpty() -> EmptyNote("没有 LLM 调用记录")
                    else -> {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            records.forEach { r ->
                                val recShape = RoundedCornerShape(9.dp)
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .padding(start = 8.dp)
                                        .clip(recShape)
                                        .background(Color(0x08123B2F))
                                        .border(1.dp, JarvisLine, recShape)
                                        .padding(horizontal = 10.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Column(Modifier.weight(1f)) {
                                        Text(r.optString("model").ifBlank { "unknown" }, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold, color = JarvisText, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        Text(
                                            "${formatTime(r.optString("ts"))} · 输入 ${formatTokens(r.optInt("inputTokens"))} · 输出 ${formatTokens(r.optInt("outputTokens"))}",
                                            fontSize = 11.sp,
                                            color = JarvisMuted,
                                        )
                                    }
                                    Column(horizontalAlignment = Alignment.End) {
                                        Text("${formatTokens(r.optInt("inputTokens") + r.optInt("outputTokens") + r.optInt("cacheReadTokens") + r.optInt("cacheWriteTokens"))} tok", fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, color = JarvisText)
                                        if (r.has("estimatedCost")) {
                                            Text("≈ ${formatCost(r.optDouble("estimatedCost"), currency)}", fontSize = 11.sp, color = JarvisAmber, fontWeight = FontWeight.SemiBold)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TokenChip(text: String) {
    val shape = RoundedCornerShape(999.dp)
    Box(
        Modifier
            .clip(shape)
            .background(Color(0x0F123B2F))
            .padding(horizontal = 7.dp, vertical = 1.dp),
    ) {
        Text(text, fontSize = 10.5.sp, color = JarvisText, maxLines = 1)
    }
}
