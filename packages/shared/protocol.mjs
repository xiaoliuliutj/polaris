/**
 * Polaris 协议（共享定义）
 *
 * 约定：
 *   - 所有 WS 消息都是 JSON，字段 type 为消息名
 *   - 请求带 requestId；服务端响应原样带回
 *   - 聊天消息带 messageId（客户端幂等键）；服务端消息带 seq（单调递增）
 *   - 二进制/文件不走 WS，走 REST
 */

export const PROTOCOL_VERSION = 1

export const CODE_CAP = 'code.v1'

export const CODE_MESSAGE_TYPES = Object.freeze([
  'code.task.request',
  'code.task.event',
  'code.task.result',
  'code.task.question',
  'code.answer',
  'code.command',
  'code.command.result',
  'code.snapshot.request',
  'code.snapshot',
  'code.heartbeat',
  'code.heartbeat.ack',
])

export const CODE_COMMAND_ACTIONS = Object.freeze([
  'interrupt',
  'cancel',
  'merge',
  'push',
  'deploy',
])

export const CODE_PC_COMMAND_ACTIONS = Object.freeze([
  'interrupt',
  'cancel',
  'merge',
  'push',
])

export const WS_PATHS = Object.freeze({
  client: '/ws/client',
  device: '/ws/device',
})

export const MSG = Object.freeze({
  // 通用
  AUTH: 'auth',
  AUTH_OK: 'auth_ok',
  AUTH_ERROR: 'auth_error',
  HELLO: 'hello',
  HELLO_ACK: 'hello_ack',
  HEARTBEAT: 'heartbeat',
  HEARTBEAT_ACK: 'heartbeat_ack',
  ERROR: 'error',

  // 设备通道
  CALL: 'call',
  RESULT: 'result',
  DEVICE_LIST: 'device_list',
  DEVICE_EVENT: 'device_event',

  // 执行通道
  EXEC_START: 'exec.start',
  EXEC_STARTED: 'exec.started',
  EXEC_WRITE: 'exec.write',
  EXEC_CANCEL: 'exec.cancel',
  EXEC_STATUS: 'exec.status',
  EXEC_STDOUT: 'exec.stdout',
  EXEC_STDERR: 'exec.stderr',
  EXEC_EXIT: 'exec.exit',

  // 聊天 / 会话
  CHAT_SEND: 'chat.send',
  CHAT_ACK: 'chat.ack',
  MESSAGE_SINCE: 'message.since',
  MESSAGE_PAGE: 'message.page',
  SESSION_CURRENT: 'session.current',
  SESSION_STATE: 'session.state',
  TURN_STARTED: 'turn.started',
  TEXT_DELTA: 'text.delta',
  TOOL_CALL: 'tool.call',
  TOOL_RESULT: 'tool.result',
  TURN_FINISHED: 'turn.finished',
  TURN_FAILED: 'turn.failed',
  APPROVAL_REQUEST: 'approval.request',
  APPROVAL_DECISION: 'approval.decision',
  DELIVERY: 'delivery',
})

export const MESSAGE_TYPES = Object.freeze([
  'user',
  'assistant',
  'tool',
  'system',
  'file',
])

export const TOOL_CAPS = Object.freeze({
  echo: 'echo',
  sysInfo: 'sys.info',
  fsList: 'fs.list',
  fsRead: 'fs.read',
  fsWrite: 'fs.write',
  exec: 'exec',
  execRun: 'exec.run',
  screenshot: 'screenshot',
  location: 'android.location',
  sms: 'android.sms',
  alarm: 'android.alarm',
})