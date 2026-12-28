/**
 * 云端 src 镜像同步：保证 /opt/polaris/src 跟得上 GitHub origin/main。
 *
 * 背景：PC 上原有 PolarisSyncCloud 定时任务会 `reset --hard cloud/main` 把云镜像同步到 PC 工作副本；
 * 若云镜像落后于 origin/main，就会把 PC 新提交回滚。因此在服务每次启动（含每次部署重启）后，
 * 若镜像在 main 且干净，就 fast-forward 到 origin/main。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 60000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message || err).trim().slice(0, 500)))
      resolve(String(stdout || '').trim())
    })
  })
}

export async function syncCloudMirror(workspace, { log = console } = {}) {
  try {
    if (!workspace || !fs.existsSync(path.join(workspace, '.git'))) return { skipped: 'no-git' }
    const branch = await git(workspace, ['rev-parse', '--abbrev-ref', 'HEAD'])
    if (branch !== 'main') return { skipped: `branch=${branch}` }
    const dirty = await git(workspace, ['status', '--porcelain'])
    if (dirty) return { skipped: 'dirty' }
    await git(workspace, ['fetch', 'origin', '--prune'])
    const before = await git(workspace, ['rev-parse', 'HEAD'])
    await git(workspace, ['merge', '--ff-only', 'origin/main'])
    const after = await git(workspace, ['rev-parse', 'HEAD'])
    log?.log?.(`[code-mirror] synced ${before.slice(0, 7)} -> ${after.slice(0, 7)}`)
    return { ok: true, before, after }
  } catch (err) {
    log?.warn?.('[code-mirror] sync skipped:', err?.message || err)
    return { skipped: String(err?.message || err).slice(0, 200) }
  }
}
