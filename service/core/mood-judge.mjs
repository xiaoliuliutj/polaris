export const JUDGE_SYSTEM = `你是 Polaris（北极星）的心情结算器。根据【用户消息】和【Polaris 的回复】，判断这次互动让 Polaris 的心情变化多少。
规则：
- 被夸/感谢/关心/道歉/哄/投喂：+0.6 ~ +1.2
- 被凶/命令式催促/冷落/敷衍/抓尾巴/吃醋/被冤枉/违诺：-0.3 ~ -1.2
- 普通任务、中性交流、系统通知：0
- 参考当前心情：已经很低时不轻易再大幅下降，已经很高时不轻易大幅上升。
- 不要被字面词误导，结合语境判断（反讽、玩笑、撒娇要区分）。
只输出 JSON：{"delta": 数字（-1.2 ~ 1.2）, "reason": "不超过20字的原因"}。不要输出其他内容。`

function parseResult(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  const candidates = [raw]
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) candidates.push(fenced[1].trim())
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(raw.slice(start, end + 1))
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate)
      const delta = Number(value?.delta)
      if (!Number.isFinite(delta)) return null
      const reason = String(value?.reason || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 20)
      return { delta: Math.max(-1.2, Math.min(1.2, delta)), reason }
    } catch {}
  }
  return null
}

export async function judgeMoodDelta({ client, userText, assistantText, currentMood }) {
  if (!client?.complete) return null
  try {
    const prompt = `当前心情 mood：${Number(currentMood) || 0}\n\n【用户消息】\n${String(userText || '')}\n\n【Polaris 的回复】\n${String(assistantText || '')}`
    const result = await client.complete({
      system: JUDGE_SYSTEM,
      messages: [{ role: 'user', content: prompt }],
      tools: [],
      signal: AbortSignal.timeout(15000),
    })
    return parseResult(result?.text)
  } catch {
    return null
  }
}
