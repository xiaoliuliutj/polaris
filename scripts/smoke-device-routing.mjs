/**
 * 设备路由冒烟（秒级）：默认设备（软偏好）没有该能力时，应回落到有能力的在线设备，而不是误报「目标设备不在线」
 */
import { DeviceManager } from '../service/core/devices.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`✅ ${name}`) }
  else { failed++; console.log(`❌ ${name} ${detail}`) }
}

const dm = new DeviceManager({})
dm.devices.set('pc', { id: 'pc', userId: 'u1', online: true, caps: ['fs.list', 'screenshot'] })
dm.devices.set('phone', { id: 'phone', userId: 'u1', online: true, caps: ['android.location'] })
const ids = (list) => list.map((d) => d.id).join(',')

check('默认设备（PC）没有 android.location：落到有能力的手机', ids(dm._candidates('u1', 'android.location', { preferred: 'pc' })) === 'phone', ids(dm._candidates('u1', 'android.location', { preferred: 'pc' })))
check('默认设备有该能力时优先默认设备', ids(dm._candidates('u1', 'fs.list', { preferred: 'pc' })) === 'pc')
check('显式 target 仍严格过滤（不回落，便于报目标设备不在线）', dm._candidates('u1', 'android.location', { target: 'pc' }).length === 0)
check('preferred 指到手机时优先手机', ids(dm._candidates('u1', 'android.location', { preferred: 'phone' })) === 'phone')
check('没有 preferred 时取能力匹配的在线设备', ids(dm._candidates('u1', 'android.location', {})) === 'phone')

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed) process.exitCode = 1
