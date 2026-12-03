/**
 * Polaris 设备协议（共享定义）v1
 *
 * ===== 工具通道（短时、原子、无状态）=====
 * 设备 → 服务端：
 *   hello        { type, deviceId, name, caps[], protocol }
 *   heartbeat    { type, ts }
 *   result       { type, callId, ok, data?, error? }
 * 服务端 → 设备：
 *   hello_ack    { type, deviceId, server, protocol }
 *   call         { type, callId, tool, args }
 *   heartbeat_ack{ type, ts }
 *
 * ===== 执行通道（长时、有状态、流式）=====
 * 控制器 → 服务端：
 *   exec.start   { type, cmd, cwd?, timeoutMs?, target? }
 *   exec.write   { type, execId, data }
 *   exec.cancel  { type, execId }
 *   exec.status  { type, execId }
 * 服务端 → 设备 / 设备 → 服务端 / 服务端 → 控制器：
 *   exec.start    { type, execId, cmd, cwd?, timeoutMs? }   // 下发
 *   exec.started  { type, execId, pid }
 *   exec.stdout   { type, execId, data }
 *   exec.stderr   { type, execId, data }
 *   exec.exit     { type, execId, code?, signal?, error? }
 *   exec.status   { type, execId, ... }                     // 查询结果
 *
 * ===== 控制器通道 =====
 *   client_hello / list_devices / command → command_result
 *   device_list  { type, devices[] }
 */
export const PROTOCOL_VERSION = 1
