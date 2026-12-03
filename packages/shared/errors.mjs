/**
 * Polaris 统一错误模型（P0 契约 §4）
 *
 * 所有 HTTP / WS / 设备 RPC 错误共用同一信封：
 *   { ok: false, error: { code, message, details?, retryable?, retryAfterMs?, traceId? } }
 *
 * 规则：
 *   - code 稳定，客户端按 code 分支
 *   - message 可翻译，不包含路径/凭证/堆栈
 *   - details 只放结构化非敏感信息
 *   - retryable / retryAfterMs 指导客户端重试
 */

export const ERROR_CODES = Object.freeze({
  // AUTH
  AUTH_UNAUTHENTICATED: 'AUTH_UNAUTHENTICATED',
  AUTH_TOKEN_EXPIRED: 'AUTH_TOKEN_EXPIRED',
  AUTH_FORBIDDEN: 'AUTH_FORBIDDEN',
  AUTH_BAD_CREDENTIALS: 'AUTH_BAD_CREDENTIALS',
  AUTH_PAIRING_EXPIRED: 'AUTH_PAIRING_EXPIRED',
  AUTH_ALREADY_INITIALIZED: 'AUTH_ALREADY_INITIALIZED',
  AUTH_SETUP_LOCALHOST_ONLY: 'AUTH_SETUP_LOCALHOST_ONLY',

  // PROTOCOL
  PROTOCOL_UNSUPPORTED: 'PROTOCOL_UNSUPPORTED',
  PROTOCOL_BAD_REQUEST: 'PROTOCOL_BAD_REQUEST',
  PROTOCOL_SCHEMA_INVALID: 'PROTOCOL_SCHEMA_INVALID',

  // SESSION / MEMORY
  SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
  SESSION_BUSY: 'SESSION_BUSY',
  SESSION_COMPACTING: 'SESSION_COMPACTING',
  MEMORY_NOT_FOUND: 'MEMORY_NOT_FOUND',

  // RUN / TASK
  RUN_NOT_FOUND: 'RUN_NOT_FOUND',
  RUN_ALREADY_FINISHED: 'RUN_ALREADY_FINISHED',
  RUN_INTERRUPTED: 'RUN_INTERRUPTED',
  RUN_LIMIT_EXCEEDED: 'RUN_LIMIT_EXCEEDED',
  TASK_NOT_FOUND: 'TASK_NOT_FOUND',
  TASK_LEASE_EXPIRED: 'TASK_LEASE_EXPIRED',
  TASK_WORKSPACE_LOCKED: 'TASK_WORKSPACE_LOCKED',
  TASK_NO_ROLLBACK_POINT: 'TASK_NO_ROLLBACK_POINT',

  // DEVICE / TOOL / EXEC
  DEVICE_OFFLINE: 'DEVICE_OFFLINE',
  DEVICE_NOT_FOUND: 'DEVICE_NOT_FOUND',
  DEVICE_CAPABILITY_MISSING: 'DEVICE_CAPABILITY_MISSING',
  DEVICE_UPDATE_REQUIRED: 'DEVICE_UPDATE_REQUIRED',
  TOOL_NOT_FOUND: 'TOOL_NOT_FOUND',
  TOOL_EXEC_FAILED: 'TOOL_EXEC_FAILED',
  TOOL_TIMEOUT: 'TOOL_TIMEOUT',
  TOOL_DENIED: 'TOOL_DENIED',
  EXEC_SPAWN_FAILED: 'EXEC_SPAWN_FAILED',
  EXEC_TIMEOUT: 'EXEC_TIMEOUT',
  EXEC_CANCELLED: 'EXEC_CANCELLED',
  EXEC_OUTPUT_LIMIT: 'EXEC_OUTPUT_LIMIT',

  // MODEL
  MODEL_RATE_LIMITED: 'MODEL_RATE_LIMITED',
  MODEL_TIMEOUT: 'MODEL_TIMEOUT',
  MODEL_CONTEXT_OVERFLOW: 'MODEL_CONTEXT_OVERFLOW',
  MODEL_PROVIDER_ERROR: 'MODEL_PROVIDER_ERROR',
  MODEL_CAPABILITY_MISSING: 'MODEL_CAPABILITY_MISSING',

  // DEPLOY / CONFIG
  DEPLOY_PREFLIGHT_FAILED: 'DEPLOY_PREFLIGHT_FAILED',
  DEPLOY_HEALTH_FAILED: 'DEPLOY_HEALTH_FAILED',
  DEPLOY_ROLLED_BACK: 'DEPLOY_ROLLED_BACK',
  DEPLOY_SCHEMA_MISMATCH: 'DEPLOY_SCHEMA_MISMATCH',
  DEPLOY_CONFIG_INVALID: 'DEPLOY_CONFIG_INVALID',

  // STORAGE / INTERNAL
  STORAGE_DISK_FULL: 'STORAGE_DISK_FULL',
  STORAGE_WRITE_FAILED: 'STORAGE_WRITE_FAILED',
  INTERNAL_UNEXPECTED: 'INTERNAL_UNEXPECTED',
})

export class AppError extends Error {
  constructor(code, message, { details = null, retryable = false, retryAfterMs = null, cause = null } = {}) {
    super(message || code)
    this.name = 'AppError'
    this.code = code
    this.details = details
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
    if (cause) this.cause = cause
  }

  toJSON(traceId = null) {
    const error = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    }
    if (this.details) error.details = this.details
    if (this.retryAfterMs) error.retryAfterMs = this.retryAfterMs
    if (traceId) error.traceId = traceId
    return error
  }
}

export function makeError(code, message, options) {
  return new AppError(code, message, options)
}

export function toAppError(err, fallbackCode = ERROR_CODES.INTERNAL_UNEXPECTED) {
  if (err instanceof AppError) return err
  return new AppError(fallbackCode, err?.message || '内部错误', { cause: err })
}

export function okEnvelope(data = null) {
  return data === null ? { ok: true } : { ok: true, data }
}

export function errorEnvelope(err, traceId = null) {
  const appErr = toAppError(err)
  return { ok: false, error: appErr.toJSON(traceId) }
}

/** 给 WS 事件用的错误对象（不带信封） */
export function errorPayload(err, traceId = null) {
  return toAppError(err).toJSON(traceId)
}
