package dev.polaris.tianquan.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * 轻量 Markdown 渲染（聊天消息用，零依赖）：
 *   - 代码块 ```...```（等宽字体 + 浅底 + 横向滚动）
 *   - 标题 # 前缀（按加粗显示）
 *   - 行内 **加粗** / `行内代码` / *斜体* / ~~删除线~~ / [文本](链接)
 */

private sealed class MarkdownBlock {
    data class Paragraph(val text: String) : MarkdownBlock()
    data class Code(val text: String) : MarkdownBlock()
}

private val HEADING_RE = Regex("^#{1,6}\\s+(.*)$")
private val InlineCodeBg = Color(0xFFEFECE1)

private fun parseMarkdownBlocks(raw: String): List<MarkdownBlock> {
    val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
    val blocks = mutableListOf<MarkdownBlock>()
    val textBuf = StringBuilder()
    val codeBuf = StringBuilder()
    var inCode = false

    fun flushText() {
        val joined = textBuf.toString().trim('\n')
        if (joined.isNotBlank()) blocks.add(MarkdownBlock.Paragraph(joined))
        textBuf.setLength(0)
    }

    normalized.split('\n').forEach { line ->
        val trimmed = line.trimStart()
        if (trimmed.startsWith("```")) {
            if (inCode) {
                blocks.add(MarkdownBlock.Code(codeBuf.toString().trimEnd('\n')))
                codeBuf.setLength(0)
                inCode = false
            } else {
                flushText()
                inCode = true
                codeBuf.setLength(0)
            }
            return@forEach
        }
        if (inCode) {
            codeBuf.append(line).append('\n')
            return@forEach
        }
        val heading = HEADING_RE.find(trimmed)
        if (heading != null) {
            textBuf.append("**").append(heading.groupValues[1]).append("**").append('\n')
        } else {
            textBuf.append(line).append('\n')
        }
    }
    if (inCode) blocks.add(MarkdownBlock.Code(codeBuf.toString().trimEnd('\n')))
    flushText()
    if (blocks.isEmpty()) blocks.add(MarkdownBlock.Paragraph(""))
    return blocks
}

private fun inlineMarkdown(text: String, baseColor: Color): AnnotatedString = buildAnnotatedString {
    var i = 0
    while (i < text.length) {
        when {
            text.startsWith("**", i) -> {
                val end = text.indexOf("**", i + 2)
                if (end > i + 2) {
                    withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = baseColor)) {
                        append(text.substring(i + 2, end))
                    }
                    i = end + 2
                } else {
                    append("**")
                    i += 2
                }
            }
            text.startsWith("~~", i) -> {
                val end = text.indexOf("~~", i + 2)
                if (end > i + 2) {
                    withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                        append(text.substring(i + 2, end))
                    }
                    i = end + 2
                } else {
                    append("~~")
                    i += 2
                }
            }
            text[i] == '`' -> {
                val end = text.indexOf('`', i + 1)
                if (end > i + 1) {
                    withStyle(
                        SpanStyle(
                            fontFamily = FontFamily.Monospace,
                            color = JarvisGreenSoft,
                            background = InlineCodeBg,
                        ),
                    ) {
                        append(text.substring(i + 1, end))
                    }
                    i = end + 1
                } else {
                    append('`')
                    i++
                }
            }
            text[i] == '*' -> {
                val nextIsStar = i + 1 < text.length && text[i + 1] == '*'
                val end = if (!nextIsStar) text.indexOf('*', i + 1) else -1
                val endNextIsStar = end >= 0 && end + 1 < text.length && text[end + 1] == '*'
                if (end > i + 1 && !endNextIsStar) {
                    withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                        append(text.substring(i + 1, end))
                    }
                    i = end + 1
                } else {
                    append('*')
                    i += if (nextIsStar) 2 else 1
                }
            }
            text[i] == '[' -> {
                val close = text.indexOf("](", i + 1)
                val end = if (close > i) text.indexOf(')', close + 2) else -1
                if (close > i && end > close) {
                    val label = text.substring(i + 1, close)
                    withStyle(SpanStyle(color = JarvisGreenSoft, textDecoration = TextDecoration.Underline)) {
                        append(label.ifBlank { text.substring(close + 2, end) })
                    }
                    i = end + 1
                } else {
                    append('[')
                    i++
                }
            }
            else -> {
                append(text[i])
                i++
            }
        }
    }
}

@Composable
fun MarkdownText(
    text: String,
    color: Color,
    fontSize: TextUnit = 14.sp,
    lineHeight: TextUnit = 21.sp,
    modifier: Modifier = Modifier,
) {
    val blocks = remember(text) { parseMarkdownBlocks(text) }
    Column(modifier) {
        blocks.forEachIndexed { index, block ->
            if (index > 0) {
                val gap = if (block is MarkdownBlock.Code || blocks[index - 1] is MarkdownBlock.Code) 6.dp else 4.dp
                Spacer(Modifier.height(gap))
            }
            when (block) {
                is MarkdownBlock.Code -> {
                    val shape = RoundedCornerShape(8.dp)
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .clip(shape)
                            .background(InlineCodeBg)
                            .border(1.dp, JarvisLine, shape)
                            .horizontalScroll(rememberScrollState())
                            .padding(horizontal = 9.dp, vertical = 7.dp),
                    ) {
                        Text(
                            text = block.text,
                            color = JarvisText,
                            fontSize = (fontSize.value * 0.86f).sp,
                            lineHeight = (lineHeight.value * 0.86f).sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                }
                is MarkdownBlock.Paragraph -> {
                    Text(
                        text = inlineMarkdown(block.text, color),
                        color = color,
                        fontSize = fontSize,
                        lineHeight = lineHeight,
                    )
                }
            }
        }
    }
}
