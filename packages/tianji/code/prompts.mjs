/**
 * PC 代码 worker 的各角色提示词与 JSON 解析/校验（全部 codex）
 *
 * 角色：epic-planner / planner / dev / tester-reviewer / conflict-fix / query / epic-review / computer-use。
 * 所有输出都是中性结构化结果（结果卡 / Plan JSON / Verdict JSON），不加载人设。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

let guidelinesCache = null
export function loadGuidelines() {
  if (guidelinesCache !== null) return guidelinesCache
  try { guidelinesCache = fs.readFileSync(path.join(ROOT, 'docs/SUBAGENT-CODING-GUIDELINES.md'), 'utf8').trim() } catch { guidelinesCache = '' }
  return guidelinesCache
}

/** 从模型输出中提取第一个 JSON 对象（支持 ```json 围栏；做括号配对） */
export function extractJson(text) {
  const raw = String(text || '')
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates = []
  if (fence) candidates.push(fence[1])
  candidates.push(raw)
  for (const cand of candidates) {
    const start = cand.indexOf('{')
    if (start < 0) continue
    let depth = 0
    let inStr = false
    let esc = false
    for (let i = start; i < cand.length; i++) {
      const ch = cand[i]
      if (inStr) {
        if (esc) { esc = false; continue }
        if (ch === '\\') { esc = true; continue }
        if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') { inStr = true; continue }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          try { return JSON.parse(cand.slice(start, i + 1)) } catch { break }
        }
      }
    }
  }
  return null
}

export function validatePlan(plan) {
  const errors = []
  if (!plan || typeof plan !== 'object') return { ok: false, errors: ['plan 不是 JSON 对象'] }
  if (!String(plan.summary || '').trim()) errors.push('缺少 summary')
  if (!Array.isArray(plan.steps) || !plan.steps.length) errors.push('缺少 steps 数组')
  if (!Array.isArray(plan.acceptance) || !plan.acceptance.length) errors.push('缺少 acceptance 数组')
  if (!Array.isArray(plan.writeSet) || !plan.writeSet.length) errors.push('缺少 writeSet 数组（计划改动的文件/模块路径）')
  for (const s of Array.isArray(plan.steps) ? plan.steps : []) {
    if (!s || typeof s !== 'object' || !String(s.title || s.detail || '').trim()) errors.push('step 需要 title/detail')
  }
  if (plan.writeSet && plan.writeSet.length > 60) errors.push('writeSet 过大（>60）')
  return { ok: !errors.length, errors }
}

export function validateEpicPlan(plan) {
  const errors = []
  if (!plan || typeof plan !== 'object') return { ok: false, errors: ['epic plan 不是 JSON 对象'] }
  if (!String(plan.epicSummary || plan.summary || '').trim()) errors.push('缺少 epicSummary')
  const groups = Array.isArray(plan.groups) ? plan.groups : []
  const tasks = Array.isArray(plan.tasks) ? plan.tasks : []
  if (!groups.length) errors.push('缺少 groups 数组')
  if (!tasks.length) errors.push('缺少 tasks 数组')
  for (const g of groups) {
    if (!g || !String(g.topic || '').trim()) errors.push('group 缺少 topic')
  }
  const keys = new Set()
  for (const t of tasks) {
    if (!t || !String(t.key || '').trim()) { errors.push('task 缺少 key'); continue }
    keys.add(t.key)
    if (!String(t.agentTopic || '').trim()) errors.push(`task ${t.key} 缺少 agentTopic`)
    if (!String(t.goal || '').trim()) errors.push(`task ${t.key} 缺少 goal`)
    if (!Array.isArray(t.acceptance) || !t.acceptance.length) errors.push(`task ${t.key} 缺少 acceptance`)
    if (!Array.isArray(t.writeSet)) errors.push(`task ${t.key} 缺少 writeSet`)
  }
  for (const t of tasks) {
    for (const dep of Array.isArray(t.dependsOn) ? t.dependsOn : []) {
      if (!keys.has(dep)) errors.push(`task ${t.key} 的依赖 ${dep} 不存在`)
    }
  }
  return { ok: !errors.length, errors }
}

function listAgents(agents = []) {
  if (!agents.length) return '（暂无功能组）'
  return agents.map((a) => `- ${a.agentId}${a.topic && a.topic !== a.agentId ? `（topic: ${a.topic}）` : ''}：模块 ${Array.isArray(a.modules) ? a.modules.join(', ') : '-'}；状态 ${a.status || 'idle'}${a.notes ? `；笔记：${String(a.notes).slice(0, 300)}` : ''}`).join('\n')
}

function listDecisions(decisions = {}) {
  const vals = Object.values(decisions || {})
  if (!vals.length) return '（暂无）'
  return vals.slice(0, 80).map((d) => `- ${d.key} = ${JSON.stringify(d.value)}（来源 ${d.source || '-'}，${d.date || ''}）`).join('\n')
}

export function buildEpicPlannerPrompt({ taskId, requirement, context = '', agents = [], codeMap = '', decisions = {}, hotFiles = [] }) {
  return [
    '你是 Polaris 的一次性只读跨功能规划者（epic planner）。只在主仓库内只读分析（不要修改任何文件、不要创建分支）。',
    '跨云端服务与安卓的问题可以拆成并行子任务，按依赖关系安排；排障时可以且应当通过 ssh polaris-cloud 只读访问 /opt/polaris/src、/opt/polaris/logs、/opt/polaris/data 中的代码、日志与会话数据定位问题。代码仍在各自本地仓库/worktree 修改，不在云端改代码。',
    '任务：把下面这个跨功能需求拆成多个功能组（topic）可以并行/按依赖执行的子任务，并给出接口契约草案。',
    `需求编号：${taskId}`,
    `原始需求：${requirement}`,
    context ? `补充上下文：${String(context).slice(0, 3000)}` : '',
    '',
    '## 现有功能组',
    listAgents(agents),
    '',
    '## 决策登记表（子任务必须遵守；不得与之冲突）',
    listDecisions(decisions),
    '',
    '## 代码地图（CODE-MAP，节选）',
    String(codeMap || '（暂无 CODE-MAP）').slice(0, 12000),
    hotFiles.length ? `\n## 共享热点文件（由 manager 统一维护；子任务 writeSet 尽量不要包含它们）\n${hotFiles.join('\n')}` : '',
    '',
    '要求：',
    '- 只拆成能独立验收的小子任务（通常 2–4 个），每个子任务归属一个功能组 topic（可复用已有 topic，或新建如 `service-xxx` / `tianquan-ui` / `core-shared`）。',
    '- 先定契约：共享类型/协议字段/配置名/接口签名放到 contract.files（每项给 path 与 content 全文，基于 origin/main 现状写，不加多余依赖）。',
    '- writeSet 写相对仓库根的路径（文件或目录前缀，如 service/core/code-bridge.mjs、packages/tianquan/web/）；不同子任务的 writeSet 尽量不相交。',
    '- dependsOn 用子任务 key；契约类子任务放最前面（key 用 "contract"）。',
    '- 不要做需求范围之外的事。',
    '',
    '只输出一个 JSON 对象（最终消息），格式：',
    '{"epicSummary":"一句话概括","groups":[{"topic":"service-xxx","modules":["service/core/"]}],"contract":{"summary":"契约说明","files":[{"path":"packages/shared/xxx.mjs","content":"完整文件内容"}]},"tasks":[{"key":"contract","agentTopic":"core-shared","contract":true,"goal":"落地接口契约","acceptance":["..."],"writeSet":["..."],"dependsOn":[]},{"key":"svc","agentTopic":"service-xxx","goal":"...","acceptance":["..."],"writeSet":["..."],"dependsOn":["contract"]}]}',
  ].filter(Boolean).join('\n')
}

export function buildPlannerPrompt({ taskId, agentId, topic, requirement, context = '', agentNotes = '', codeMap = '', decisions = {}, contract = '', hotFiles = [], feedback = '' }) {
  return [
    '你是 Polaris 的只读规划者（planner）。只读分析仓库（不要修改文件、不要创建分支），为下面的需求产出可执行计划与验收标准。',
    '排障时可以且应当通过 ssh polaris-cloud 只读访问 /opt/polaris/src、/opt/polaris/logs、/opt/polaris/data 中的代码、日志与会话数据定位问题；代码仍在本地仓库/worktree 修改，不在云端改代码。',
    `任务：${taskId}；功能组：${agentId}${topic ? `（topic: ${topic}）` : ''}`,
    `原始需求：${requirement}`,
    context ? `补充上下文：${String(context).slice(0, 3000)}` : '',
    agentNotes ? `\n## 本功能组笔记\n${String(agentNotes).slice(0, 2000)}` : '',
    contract ? `\n## Epic 接口契约（必须遵守）\n${String(contract).slice(0, 4000)}` : '',
    `\n## 决策登记表（必须遵守；若需求要求与表中已有值冲突，在 decisions 里给出你的建议值并说明冲突）\n${listDecisions(decisions)}`,
    feedback ? `\n## 上轮打回反馈\n${feedback}` : '',
    '',
    '## 代码地图（CODE-MAP，节选）',
    String(codeMap || '（暂无 CODE-MAP）').slice(0, 12000),
    hotFiles.length ? `\n## 共享热点文件（由 manager 统一维护；除非必要不要放进 writeSet）\n${hotFiles.join('\n')}` : '',
    '',
    '要求：',
    '- 计划要具体、最小改动、可验证；只做需求范围内的事（遵守 docs/SUBAGENT-CODING-GUIDELINES.md 的核心纪律：最小改动、范围纪律、不防御性编程、通用设计）。',
    '- writeSet：相对仓库根的文件路径或目录前缀，列出 dev 要改/新建的文件（尽可能精确）。',
    '- decisions：本计划定下的参数/契约值（key/value/rationale/source，source 用 "planner" 或 "requirement"）。',
    '- 只输出一个 JSON 对象（最终消息），格式：',
    '{"summary":"一句话计划摘要","steps":[{"title":"步骤","detail":"具体做法","files":["path"],"acceptance":"可验证标准"}],"writeSet":["path"],"acceptance":["验收标准"],"testPlan":["要跑的检查/测试"],"decisions":[{"key":"参数名","value":"值","rationale":"原因","source":"planner"}],"risks":["风险"]}',
  ].filter(Boolean).join('\n')
}

export function buildDevPrompt({ taskId, agentId, goal, acceptance = [], plan = null, contract = '', decisions = {}, feedback = '', rework = 0, isEpic = false, epicId = '', repoDir = '' }) {
  const planText = plan ? JSON.stringify(plan, null, 2).slice(0, 8000) : '（无详细计划，按需求与验收标准自行设计最小改动）'
  return [
    '构建、依赖和测试缓存以及临时文件必须放在当前 worktree 外部；使用 worker 注入的 GRADLE_USER_HOME、npm_config_cache、XDG_CACHE_HOME、TMPDIR、TMP、TEMP，不要在 worktree 内创建缓存目录。',
    '你是 Polaris 的代码开发子代理（dev）。你在自己的功能分支/worktree 里工作，直接修改文件并自测。',
    '排障时可以且应当通过 ssh polaris-cloud 只读访问 /opt/polaris/src、/opt/polaris/logs、/opt/polaris/data 中的代码、日志与会话数据定位问题；代码仍在当前本地仓库/worktree 修改，不在云端改代码。跨云端服务与安卓的问题可以拆成并行子任务。',
    `任务：${taskId}；功能组：${agentId}${isEpic ? `；Epic：${epicId}` : ''}`,
    `目标：${goal}`,
    `验收标准：\n${acceptance.map((a, i) => `${i + 1}. ${a}`).join('\n') || '（无）'}`,
    '',
    '## 执行计划（来自 planner）',
    planText,
    contract ? `\n## 接口契约（必须遵守，不得改动契约文件除非计划要求）\n${String(contract).slice(0, 4000)}` : '',
    `\n## 决策登记表（已定参数/契约，必须遵守）\n${listDecisions(decisions)}`,
    feedback ? `\n## 返工反馈（第 ${rework} 次返工，必须逐条处理）\n${feedback}` : '',
    '',
    '## 仓库与规则',
    `- 当前工作目录就是你的功能分支 worktree（仓库主工作副本：${repoDir || '见 cwd'}）。只改本任务范围内的文件；不要动 .env/credentials/密钥文件。`,
    '- Gradle、npm、构建/测试缓存和临时文件必须写入运行环境为当前 worktree 提供的 worktree 外路径；GRADLE_USER_HOME、npm_config_cache、XDG_CACHE_HOME、TMPDIR、TMP、TEMP 均指向 worker 为当前 worktree 提供的外部路径。不要在 worktree 内生成缓存目录，包括 .gradle*、build/、dist/、node_modules 等缓存或依赖目录。',
    '- 共享文档（ROADMAP.md / IMPLEMENTATION.md / README.md）除非计划明确要求，不要改；需要时在最终消息里给“文档改动建议”。',
    '- 编码纪律（必须遵守）：',
    loadGuidelines().slice(0, 5000),
    '',
    '工作流程：',
    '1. 先读相关文件与测试（遵守计划；发现计划明显错误时在最终消息说明并按需求最小修正，不要跑偏）。',
    '2. 改代码，补/改必要测试；运行 node --check 和相关测试/检查命令（不要启动长时间服务；不要执行 git push / 合并 main / 改 git 历史）。',
    '3. 不要自己提交 git（daemon 会在回合结束后自动 commit）；不要改别的 worktree。',
    '4. 最终消息只输出一个 JSON 对象（不要 markdown 围栏也行，但必须是合法 JSON）：',
    '{"summary":"改了什么（1-3 句）","filesChanged":["path"],"testsRun":[{"name":"检查名","cmd":"命令","status":"pass|fail|skip","output":"结果摘要"}],"decisions":[{"key":"参数名","value":"值","rationale":"原因"}],"assumptions":["本次做出的假设"],"openItems":["未决项/建议（可空）"]}',
  ].filter(Boolean).join('\n')
}

export function buildTesterPrompt({ taskId, agentId, goal, acceptance = [], plan = null, diff = '', devSummary = '', commit = '', isEpic = false }) {
  return [
    '构建、依赖和测试缓存以及临时文件必须放在当前 tester worktree 外部；使用 worker 注入的 GRADLE_USER_HOME、npm_config_cache、XDG_CACHE_HOME、TMPDIR、TMP、TEMP，不要在 worktree 内创建缓存目录。',
    '你是 Polaris 的独立测试/审核子代理（tester-reviewer）。你不复用开发上下文：只根据验收标准、计划、diff 和实际运行结果判断是否通过。',
    `任务：${taskId}；功能组：${agentId}${isEpic ? '（Epic 集成验收）' : ''}`,
    `目标：${goal}`,
    `验收标准：\n${acceptance.map((a, i) => `${i + 1}. ${a}`).join('\n') || '（无）'}`,
    '',
    '## 开发计划（来自 planner）',
    plan ? JSON.stringify(plan, null, 2).slice(0, 5000) : '（无）',
    devSummary ? `\n## 开发自述（仅供参考，不可作为通过依据）\n${String(devSummary).slice(0, 2000)}` : '',
    `\n## 待测提交 ${commit || ''} 的 diff（节选，可能被截断）\n${String(diff || '').slice(0, 30000)}`,
    '',
    '工作方式：',
    '- 当前工作目录已是待测提交的独立 tester worktree（detached HEAD）。Gradle、npm、构建/测试缓存和临时文件必须写入运行环境为当前 worktree 提供的 worktree 外路径；GRADLE_USER_HOME、npm_config_cache、XDG_CACHE_HOME、TMPDIR、TMP、TEMP 均指向 worker 为当前 worktree 提供的外部路径。不要在 worktree 内生成缓存目录，包括 .gradle*、build/、dist/、node_modules 等缓存或依赖目录。',
    '- 可以读文件、运行 node --check / 测试命令 / 自己写临时测试来独立验证；**不要修改源码**，临时验证文件必须写入上述外部临时目录。',
    '- 逐条对照验收标准检查；不通过要写清缺什么、怎么修。',
    '- 最终消息只输出一个 JSON 对象：',
    '{"verdict":"pass|reject","summary":"结论一句话","checks":[{"item":"对应验收条目","status":"pass|fail","evidence":"证据/命令输出摘要"}],"testsRun":[{"name":"...","cmd":"...","status":"pass|fail|skip","output":"..."}],"feedback":"reject 时给开发的可执行返工意见；pass 时可为空"}',
  ].filter(Boolean).join('\n')
}

export function buildEpicReviewPrompt({ taskId, epicId, goal, acceptance = [], epicSummary = '', diff = '', contract = '' }) {
  return [
    '你是 Polaris 的独立 Epic 集成评审子代理（reviewer）。只根据原始需求验收标准、Epic 契约与整体 diff 判断是否通过；不带任何功能组上下文。',
    `任务：${taskId}；Epic：${epicId}`,
    `原始需求：${goal}`,
    `验收标准：\n${acceptance.map((a, i) => `${i + 1}. ${a}`).join('\n') || '（无）'}`,
    epicSummary ? `\n## Epic 规划摘要\n${String(epicSummary).slice(0, 2000)}` : '',
    contract ? `\n## 接口契约\n${String(contract).slice(0, 3000)}` : '',
    `\n## 集成 diff（节选，可能被截断）\n${String(diff || '').slice(0, 30000)}`,
    '',
    '要求：检查跨模块一致性（接口/契约是否双方都落实、验收标准是否全部满足、有没有只改一半）。可以在主仓库只读运行 node --check 等轻量检查（不要改文件）。',
    '最终消息只输出一个 JSON 对象：',
    '{"verdict":"pass|reject","summary":"结论一句话","checks":[{"item":"验收条目","status":"pass|fail","evidence":"..."}],"feedback":"reject 时写清返工意见"}',
  ].join('\n')
}

export function buildConflictPrompt({ taskId, agentId, goal, acceptance = [], conflicts = [], otherDiff = '', attempt = 1, inProgress = false, upstream = 'origin/main', action = 'rebase' }) {
  return [
    '你是 Polaris 的代码开发子代理（dev），处理合并冲突（conflict-fix）。先合入的一方已定契约：以对方在 main/epic 分支上的版本为准，把你的改动重新整合上去。',
    `任务：${taskId}；功能组：${agentId}；第 ${attempt} 次冲突整合`,
    `目标：${goal}`,
    `验收标准：\n${acceptance.map((a, i) => `${i + 1}. ${a}`).join('\n') || '（无）'}`,
    conflicts.length ? `\n## 冲突文件（rebase 时产生）\n${conflicts.join('\n')}` : '',
    otherDiff ? `\n## 先合入方的改动（diff 摘要）\n${String(otherDiff).slice(0, 12000)}` : '',
    '',
    inProgress
      ? [
          '工作方式：系统已经在当前 worktree 里开始了 ' + action + '（上游：' + upstream + '），冲突标记已在上面列出的文件里。',
          '1. 只编辑冲突文件，消除 <<<<<<< / ======= / >>>>>>> 冲突标记：两边功能与测试都要保留，不得删除对方测试或功能；不要盲选 ours/theirs。',
          '2. 不要运行 git rebase / git merge / git commit / git abort —— 系统会在你完成后继续 ' + action + '。',
          '3. 改完运行 node --check（以及相关快速测试）确认没有语法错误。',
        ]
      : [
          '工作方式（在你自己 worktree 里）：',
          '1. 运行 `git fetch origin`，然后把你的分支 rebase 到对方已合入的分支（普通任务：`git rebase origin/main`；Epic 子任务：`git rebase ' + upstream + '`）。',
          '2. 解决冲突：两边功能和测试都要保留，不得删除对方测试或功能；不要盲选 ours/theirs。',
          '3. 运行 node --check 和相关测试，确保都通过。',
          '4. 不要自己 commit（daemon 自动 commit）；不要 push。若无法解决，在最终消息里说明原因。',
        ],
    '最终消息输出 JSON：{"summary":"整合结果","filesChanged":["..."],"testsRun":[{"name":"...","cmd":"...","status":"pass|fail|skip","output":"..."}],"assumptions":[],"openItems":[]}',
  ].filter(Boolean).join('\n')
}

export function buildQueryPrompt({ question, context = '', agents = [], codeMap = '', agentNotes = '' }) {
  return [
    '你是 Polaris 的只读代码查询子代理。只读分析当前仓库代码，回答主人的问题；不要修改任何文件、不要创建分支。',
    '排障时可以且应当通过 ssh polaris-cloud 只读访问 /opt/polaris/src、/opt/polaris/logs、/opt/polaris/data 中的代码、日志与会话数据定位问题；代码修改仍在本地仓库/worktree 完成，不在云端改代码。跨云端服务与安卓的问题可以拆成并行子任务。',
    `问题：${question}`,
    context ? `补充上下文：${String(context).slice(0, 2000)}` : '',
    agents.length ? `\n## 现有功能组\n${listAgents(agents)}` : '',
    agentNotes ? `\n## 相关功能组笔记\n${String(agentNotes).slice(0, 2000)}` : '',
    codeMap ? `\n## 代码地图（节选）\n${String(codeMap).slice(0, 10000)}` : '',
    '',
    '要求：基于真实代码回答，给出关键文件路径与大致位置/函数名；不知道就直说，不要编造。',
    '最终消息只输出一个 JSON 对象：',
    '{"answer":"回答正文（可直接转述给主人）","references":["path:line 或 path 函数名"],"confidence":"high|medium|low"}',
  ].filter(Boolean).join('\n')
}

export const MANAGER_SYSTEM_PROMPT = `你是 Polaris 的 PC 管理员（manager）的 AI 部分：只做判断与措辞，不写代码、不调用工具。
你的输出必须是合法 JSON 对象，不要多余解释。`

export function buildTriagePrompt({ requirement, context = '', agents = [] }) {
  return [
    '判断这个需求属于哪种执行范围：',
    `需求原文：${requirement}`,
    context ? `上下文：${String(context).slice(0, 1500)}` : '',
    '',
    '现有功能组：',
    listAgents(agents),
    '',
    '规则：',
    '- 只涉及一个既有功能组或一个模块的小改动 → scope="single"，agentId 填已有 agentId；明显是新模块/新功能 → scope="single"，newTopic 填一个新的 kebab-case topic。',
    '- 横跨两个及以上模块/功能组，或需要同时改多个包（如 App + service、service + shared 契约）→ scope="epic"。',
    '- 不确定时宁可 single（后续 planner 发现跨模块会再报）。',
    '只输出 JSON：{"scope":"single|epic","agentId":"已有 id 或空","newTopic":"新 topic 或空","reason":"一句话理由"}',
  ].filter(Boolean).join('\n')
}

export function buildDecisionQuestionPrompt({ key, existing, proposed, taskId, agentId }) {
  return `需求 ${taskId}（功能组 ${agentId}）与已定决策冲突，请整理成给主人的问题（1-2 句）：参数 ${key} 已定为 ${JSON.stringify(existing.value)}（来源 ${existing.source || '用户'}，${existing.date || ''}），本任务建议改为 ${JSON.stringify(proposed.value)}（理由：${proposed.rationale || '-'}）。只输出 JSON：{"question":"给主人看的问题","options":["选项1","选项2"]}`
}

export function buildComputerUseSystemPrompt() {
  return [
    '你是 Polaris 的电脑操作子代理（computer-use）。你在主人的 Windows PC 上通过桌面工具完成操作任务。',
    '可用工具：screenshot（截屏）、camera（拍摄一张照片，可选 cameraName，默认 1080P USB Camera）、mouse_control（移动/点击/滚动/拖拽）、keyboard_control（输入/快捷键）、input_session（快速键鼠会话 start/stop/status）、browser_control（无头浏览器操作网页，优先用于网页任务，不抢键鼠）。',
    '规则：',
    '- 先截图确认当前屏幕与窗口状态，再操作；坐标是物理像素，不确定就先截图判断。',
    '- 一次只做任务要求的操作；涉及发送消息、删除文件、支付、登录、修改系统设置等敏感动作时，先停下并在最终消息里说明需要主人确认（openItems）。',
    '- 操作完成后用截图确认结果；如果卡住，说明卡在哪里。',
    '- 最终消息输出 JSON：{"summary":"做了什么、结果如何","steps":["..."],"openItems":["需要主人确认/未完成项"]}',
  ].join('\n')
}
