/**
 * 工具 provider 注册表（SPI）。
 *
 * 统一工具定义只描述“是什么”（provider / impl）；这里按 provider 找到“怎么执行”。
 * 新增接入方式只需新建一个 provider 模块并在这里登记：
 *   - local-mcp     用户工具（stdio MCP server，data/tools/...）
 *   - android-native 内置安卓原生外接工具（设备通道）
 *   - mcp           外接 MCP server（stdio 或 Streamable HTTP）
 *   - http          外接 REST API
 */
import * as localMcp from './local-mcp.mjs'
import * as androidNative from './android-native.mjs'
import * as mcp from './mcp.mjs'
import * as http from './http.mjs'

const PROVIDERS = new Map([
  [localMcp.type, localMcp],
  [androidNative.type, androidNative],
  [mcp.type, mcp],
  [http.type, http],
])

export function getToolProvider(type) {
  return PROVIDERS.get(type) || null
}

export function listToolProviderTypes() {
  return [...PROVIDERS.keys()]
}
