#!/usr/bin/env node
/**
 * 冒烟用假 codex：按提示词里的角色关键字输出 JSONL 事件，并在需要时改文件。
 * 用法（由 CodexRunner 调用）：node code-worker-fake-codex.mjs exec ... -
 * 不是真实模型；只用于 smoke-code-worker.mjs。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

function out(obj) { process.stdout.write(JSON.stringify(obj) + '\n') }
function emitThread(id) { out({ type: 'thread.started', thread_id: id }) }
function emitMessage(text) {
  out({ type: 'turn.started' })
  out({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } })
  out({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } })
}

let prompt = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => { prompt += d })
process.stdin.on('end', () => {
  const cwd = process.cwd()
  const threadId = 'thread-' + Buffer.from(prompt.slice(0, 40)).toString('hex').slice(0, 12)
  emitThread(threadId)
  const taskId = (prompt.match(/任务：(ct_[a-z0-9]+)/) || [])[1] || 'ct_unknown'

  // 冲突整合：把冲突文件里的标记消除，两边都保留
  if (prompt.includes('处理合并冲突')) {
    let files = []
    try {
      const s = execFileSync('git', ['diff', '--name-only', '--diff-filter=U'], { cwd, encoding: 'utf8' })
      files = s.split('\n').map((x) => x.trim()).filter(Boolean)
    } catch {}
    for (const f of files) {
      const abs = path.join(cwd, f)
      let text = fs.readFileSync(abs, 'utf8')
      text = text.replace(/^<<<<<<< .*\r?\n/gm, '').replace(/^=======\r?\n/gm, '').replace(/^>>>>>>> .*\r?\n/gm, '')
      fs.writeFileSync(abs, text, 'utf8')
    }
    emitMessage(JSON.stringify({ summary: '冲突已整合（两边保留）', filesChanged: files, testsRun: [], assumptions: [], openItems: [] }))
    return
  }

  if (prompt.includes('独立 Epic 集成评审')) {
    emitMessage(JSON.stringify({ verdict: 'pass', summary: 'Epic 集成评审通过', checks: [{ item: '集成', status: 'pass', evidence: 'ok' }] }))
    return
  }
  if (prompt.includes('独立测试/审核子代理')) {
    emitMessage(JSON.stringify({
      verdict: 'pass', summary: 'fake 测试通过',
      checks: [{ item: '验收', status: 'pass', evidence: 'fake ok' }],
      testsRun: [{ name: 'fake-check', cmd: 'node --check', status: 'pass', output: 'ok' }],
      feedback: '',
    }))
    return
  }
  if (prompt.includes('跨功能规划者（epic planner）')) {
    if (prompt.includes('EPICFAIL')) {
      emitMessage(JSON.stringify({
        epicSummary: 'fake 跨功能 Epic 故障注入',
        groups: [{ topic: 'group-a', modules: ['a/'] }, { topic: 'group-b', modules: ['b/'] }],
        contract: { summary: 'fake 接口契约', files: [{ path: 'contract.txt', content: 'contract v1\n' }] },
        tasks: [
          { key: 't1', agentTopic: 'group-a', goal: 'A 子任务：SLOW_TASK 写 a.txt', acceptance: ['a.txt 存在'], writeSet: ['a.txt'], dependsOn: [] },
          { key: 't2', agentTopic: 'group-b', goal: 'B 子任务：EPICFAIL 写 b.txt', acceptance: ['b.txt 存在'], writeSet: ['b.txt'], dependsOn: [] },
        ],
      }))
      return
    }
    emitMessage(JSON.stringify({
      epicSummary: 'fake 跨功能 Epic 完成',
      groups: [{ topic: 'group-a', modules: ['a/'] }, { topic: 'group-b', modules: ['b/'] }],
      contract: { summary: 'fake 接口契约', files: [{ path: 'contract.txt', content: 'contract v1\n' }] },
      tasks: [
        { key: 't1', agentTopic: 'group-a', goal: 'A 子任务：写 a.txt', acceptance: ['a.txt 存在'], writeSet: ['a.txt'], dependsOn: [] },
        { key: 't2', agentTopic: 'group-b', goal: 'B 子任务：写 b.txt', acceptance: ['b.txt 存在'], writeSet: ['b.txt'], dependsOn: ['t1'] },
      ],
    }))
    return
  }
  if (prompt.includes('只读代码查询子代理')) {
    emitMessage(JSON.stringify({ answer: 'fake 查询回答：功能由 README.md 定义', references: ['README.md:1'], confidence: 'high' }))
    return
  }
  if (prompt.includes('只读规划者（planner）')) {
    if (prompt.includes('EPICFAIL') && prompt.includes('功能组：group-b')) {
      // 模拟子任务失败：不输出最终消息直接退出 → codex_error
      out({ type: 'error', message: 'fake subtask planner failure' })
      return
    }
    const req = (prompt.match(/原始需求：(.*)/) || [])[1] || ''
    let writeSet = ['note.txt']; let summary = 'fake 计划：更新 note.txt'; let acc = ['note.txt 已更新']
    if (prompt.includes('功能组：group-a')) { writeSet = ['a.txt']; summary = 'fake 计划：写 a.txt'; acc = ['a.txt 存在'] }
    if (prompt.includes('功能组：group-b')) { writeSet = ['b.txt']; summary = 'fake 计划：写 b.txt'; acc = ['b.txt 存在'] }
    const decisions = []
    if (req.includes('MAXC4') || prompt.includes('MAXC4')) decisions.push({ key: 'maxConcurrent', value: 4, rationale: 'fake 想要 4', source: 'planner' })
    emitMessage(JSON.stringify({
      summary,
      steps: [{ title: '改文件', detail: '写入内容', files: writeSet, acceptance: acc[0] }],
      writeSet, acceptance: acc, testPlan: ['node --check'], decisions, risks: [],
    }))
    return
  }
  if (prompt.includes('代码开发子代理（dev）')) {
    if (prompt.includes('PROVIDER_DOWN')) {
      // 模拟中转站持续 5xx HTML 错误页
      out({ type: 'error', message: 'unexpected status 512 Payment Required: <html><head><title>订单状态异常</title></head></html>' })
      return
    }
    if (prompt.includes('PROVIDER_FLAKY')) {
      const marker = path.join(process.env.TMPDIR || os.tmpdir(), `fake-provider-flaky-${taskId}`)
      if (!fs.existsSync(marker)) {
        fs.mkdirSync(path.dirname(marker), { recursive: true })
        fs.writeFileSync(marker, '1')
        out({ type: 'error', message: 'unexpected status 512 Payment Required: <html><head><title>订单状态异常</title></head></html>' })
        return
      }
    }
    if (prompt.includes('SLOW_TASK')) {
      // 模拟慢回合：不输出 turn.completed，等待被打断杀掉
      fs.writeFileSync(path.join(cwd, 'slow-marker.txt'), 'started\n')
      setTimeout(() => { process.exit(0) }, 30000)
      return
    }
    let file = 'note.txt'
    if (prompt.includes('group-a')) file = 'a.txt'
    else if (prompt.includes('group-b')) file = 'b.txt'
    const abs = path.join(cwd, file)
    const prev = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : ''
    if (prompt.includes('NO_CHANGE')) {
      emitMessage(JSON.stringify({
        summary: 'fake 开发：本轮没有任何改动', filesChanged: [], testsRun: [],
        decisions: [], assumptions: [], openItems: [],
      }))
      return
    }
    if (prompt.includes('SELF_COMMIT')) {
      fs.writeFileSync(path.join(cwd, 'self-commit.txt'), prev + `self commit ${taskId}\n`, 'utf8')
      execFileSync('git', ['add', '-A'], { cwd, stdio: 'ignore' })
      execFileSync('git', ['-c', 'user.name=fake-dev', '-c', 'user.email=fake@local', 'commit', '-m', `dev self commit ${taskId}`], { cwd, stdio: 'ignore' })
      emitMessage(JSON.stringify({
        summary: `fake 开发完成：dev 自行提交 self-commit.txt`,
        filesChanged: ['self-commit.txt'],
        testsRun: [{ name: 'fake-check', cmd: 'node --check', status: 'pass', output: 'ok' }],
        decisions: [], assumptions: [], openItems: [],
      }))
      return
    }
    fs.writeFileSync(abs, prev + `dev ${taskId}\n`, 'utf8')
    emitMessage(JSON.stringify({
      summary: `fake 开发完成：更新 ${file}`,
      filesChanged: [file],
      testsRun: [{ name: 'fake-check', cmd: 'node --check', status: 'pass', output: 'ok' }],
      decisions: [], assumptions: ['fake assumption'], openItems: [],
    }))
    return
  }
  emitMessage(JSON.stringify({ summary: 'fake 通用输出' }))
})
