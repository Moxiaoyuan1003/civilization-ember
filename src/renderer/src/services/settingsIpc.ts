/**
 * 设置服务的 IPC 代理（渲染进程侧）。
 *
 * 主进程实现见 `src/main/settings/service.ts`：设置落 settings.json，
 * API Key 用系统密钥库加密。接口签名与 `@shared/contracts/settings` 一致，
 * 所以 store 与页面一行不用改。
 */

import type { SettingsMethod, SettingsService } from '@shared/contracts/settings'

/** 调不通主进程时的兜底错误 */
const NO_BRIDGE = '设置服务不可用：未检测到主进程桥接（请在桌面应用中运行）'

/** 发一次 IPC 调用并解包信封 */
async function call<T>(method: SettingsMethod, ...args: unknown[]): Promise<T> {
  const bridge = window.ember
  if (!bridge?.settingsInvoke) throw new Error(NO_BRIDGE)
  const res = await bridge.settingsInvoke(method, args)
  if (!res.ok) throw new Error(res.error)
  return res.data as T
}

/** 创建走 IPC 的设置服务 */
export function createIpcSettings(): SettingsService {
  return {
    getSettings: () => call('getSettings'),
    saveSettings: (settings) => call('saveSettings', settings),
    testAi: (settings) => call('testAi', settings),
    testStoragePath: (path) => call('testStoragePath', path)
  }
}
