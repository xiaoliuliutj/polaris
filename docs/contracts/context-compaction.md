# 上下文压缩接口契约

## ModelClient.complete

```js
complete({
  system,
  messages,
  tools,
  signal,
  maxTokens,
}) => Promise<{
  text: string,
  toolCalls: Array<{ id: string, name: string, args: object }>,
  usage: object,
  raw?: object,
}>
```

- `maxTokens` 可省略；省略时使用 `config.model.maxTokens`。
- 传入的 `maxTokens` 必须是正整数；不设置额外上限。
- OpenAI 兼容和 Anthropic 的非流式请求必须把生效值映射到请求体的 `max_tokens`。
- 现有 `stream()` 接口保持原有配置行为，不通过本契约新增流式预算参数。

## ConversationService.compactSession

```js
compactSession(userId, sessionId = 'default') => Promise<{
  ok: boolean,
  partial: false,
  compactedUpto?: number,
  context?: object | null,
  error?: string,
}>
```

- 压缩预算为 `compactMaxTokens = max(8192, 生效模型配置的 model.maxTokens)`。
- 摘要字符上限为 `summaryMaxChars = min(20000, floor(compactMaxTokens * 3))`。
- 模型返回空白文本时只重试一次，总计最多两次模型调用；两次都为空时失败，不更新会话摘要或压缩序号。
- 超长摘要必须截断到不超过 `summaryMaxChars`，末尾省略号计入上限。
- 同一 `userId + sessionId` 的并发压缩调用复用同一个 in-flight Promise；不同用户或不同会话必须相互隔离。
- 空摘要或模型调用失败日志至少包含 `userId`、`sessionId`、`stop_reason`、内容块类型和输出 token 数，便于诊断。

## 范围

本契约不新增共享协议字段、不新增配置文件；实现只扩展现有模型适配器和会话压缩调用。