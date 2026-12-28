/** Run 列表冒烟：超过 500 条时仍应保留 startedAt 最新记录。 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RunStore } from '../service/core/run-store.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-run-store-'))
try {
  const runStore = new RunStore(tmp)
  const runDir = path.join(tmp, 'users', 'u-runs', 'runs')
  fs.mkdirSync(runDir, { recursive: true })
  const newestRun = 'run-newest'
  fs.writeFileSync(path.join(runDir, `${newestRun}.json`), JSON.stringify({ runId: newestRun, userId: 'u-runs', status: 'completed', startedAt: '2026-12-28T12:00:00.000Z' }))
  for (let i = 0; i < 500; i++) {
    const runId = `run-old-${String(i).padStart(3, '0')}`
    fs.writeFileSync(path.join(runDir, `${runId}.json`), JSON.stringify({ runId, userId: 'u-runs', status: 'completed', startedAt: `2026-12-27T${String(i % 24).padStart(2, '0')}:00:00.000Z` }))
  }
  const latest = runStore.list('u-runs', { limit: 1 })[0]
  if (latest?.runId !== newestRun) throw new Error(`期望最新 Run 为 ${newestRun}，实际为 ${latest?.runId}`)
  console.log('✅ 超过 500 条 Run 时仍返回 startedAt 最新记录')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
