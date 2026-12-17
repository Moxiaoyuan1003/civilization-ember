/**
 * 设置与 AI 的 IPC 通道（主进程侧）。
 *
 * 与存储/摄取同一套套路：单通道 + 方法名白名单 + 统一信封。
 * 唯一额外的是 AI 的流式事件：`ai:stream` 由主进程 `webContents.send` 推出，
 * 渲染层在 preload 里 `ipcRenderer.on` 接上，按 requestId 分发给对应气泡。
 */

import { BrowserWindow } from 'electron'
import { SETTINGS_CHANNEL, SETTINGS_METHODS } from '@shared/contracts/settings'
import { AI_CHANNEL, AI_METHODS, AI_STREAM_CHANNEL } from '@shared/contracts/ai'
import type { AiChatRequest, AiService, AiStreamEvent } from '@shared/contracts/ai'
import { registerInvoker } from '../storage/ingestIpc'
import { SettingsServiceImpl, initSettings } from '../settings/service'
import { AiServiceImpl } from '../ai/service'

/** 单例：AI 服务（进行中的请求状态必须全局唯一，取消才找得到） */
let aiService: AiServiceImpl | null = null
/** 单例：设置服务 */
let settingsService: SettingsServiceImpl | null = null

/** 把流式事件推给所有窗口（当前只有主窗口） */
function broadcastStream(event: AiStreamEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(AI_STREAM_CHANNEL, event)
  }
}

/**
 * 包装 AI 服务：把 onDelta 回调转成 `ai:stream` 事件推给渲染层。
 *
 * 主进程侧的 onDelta 是给"进程内直接调用"用的；走 IPC 时渲染层传不进函数，
 * 所以这里在调用原服务时自己挂一个回调，把每段增量发成事件。
 */
function wrapAiWithStream(service: AiServiceImpl): AiService {
  return {
    async chat(request: AiChatRequest, onDelta) {
      try {
        const result = await service.chat(request, (delta) => {
          onDelta?.(delta)
          broadcastStream({ requestId: request.requestId, type: 'delta', delta })
        })
        broadcastStream({ requestId: request.requestId, type: 'done' })
        return result
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        broadcastStream({ requestId: request.requestId, type: 'error', error: message })
        throw err
      }
    },
    cancel: (requestId) => service.cancel(requestId)
  }
}

/** 注册设置 + AI 的 IPC 处理器 */
export function registerSettingsAiIpc(): void {
  settingsService = initSettings()
  aiService = new AiServiceImpl()

  registerInvoker(
    SETTINGS_CHANNEL,
    SETTINGS_METHODS,
    () => settingsService as unknown as Record<string, unknown>,
    'settings'
  )
  registerInvoker(
    AI_CHANNEL,
    AI_METHODS,
    () => wrapAiWithStream(aiService as AiServiceImpl) as unknown as Record<string, unknown>,
    'ai'
  )
}

/** 取 AI 服务（其它主进程模块需要时用） */
export function getAiService(): AiServiceImpl | null {
  return aiService
}

/** 取设置服务（其它主进程模块需要时用） */
export function getSettingsService(): SettingsServiceImpl | null {
  return settingsService
}
