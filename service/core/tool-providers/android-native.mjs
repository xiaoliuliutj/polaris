/**
 * android-native provider：内置安卓原生外接工具 → 设备通道（devices.call）。
 *
 * impl 约定：
 *   - { deviceTool: 'android.location' }                 单能力
 *   - { deviceToolMap: { list: 'android.sms.list', ... }, defaultAction }  按 action 路由
 */
export const type = 'android-native'

export async function execute(def, args, ctx = {}) {
  const impl = def.impl || {}
  const input = { ...(args || {}) }
  let deviceTool = impl.deviceTool || ''
  if (impl.deviceToolMap && typeof impl.deviceToolMap === 'object') {
    const action = String(input.action || impl.defaultAction || '')
    deviceTool = impl.deviceToolMap[action] || ''
    if (!deviceTool) {
      throw new Error(`不支持的 action：${action || '（空）'}；可用：${Object.keys(impl.deviceToolMap).join(' / ')}`)
    }
    delete input.action
  }
  if (!deviceTool) throw new Error('外接工具缺少设备能力映射（impl.deviceTool / impl.deviceToolMap）')
  if (!ctx.devices || typeof ctx.devices.call !== 'function') throw new Error('设备通道未启用')
  const { device, ...rest } = input
  return ctx.devices.call(ctx.userId, deviceTool, rest, {
    target: device || null,
    preferred: ctx.defaultDeviceId || null,
    sourceDevice: ctx.sourceDevice || null,
    timeoutMs: Number(ctx.timeoutMs) || 15000,
  })
}
