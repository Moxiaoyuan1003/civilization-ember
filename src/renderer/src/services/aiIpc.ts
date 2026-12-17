/**
 * AI 服务的 IPC 代理（渲染进程侧）。
 *
 * 主进程实现见 `src/main/ai/service.ts`：真模型走 OpenAI 兼容协议 + SSE 流式，
 * 流式增量经 `ai:stream` 事件推过来。这里把事件按 requestId 分发给对应的 onDelta，
 * 对外仍保持契约签名（chat(request, onDelta)）。
 */

import type { AiService, AiChatRequest, AiChatResult } from '@shared/contracts/ai'

/** 调不通主进程时的兜底错误 */
const NO_BRIDGE = 'AI 服务不可用：未检测到主进程桥接（请在桌面应用中运行）'

/** 进行中的流式请求（requestId → onDelta） */
const listeners = new Map<string, (delta: string) => void>()

/** 全局只订阅一次 ai:stream 事件 */
let subscribed = false

function ensureSubscribed(): void {
  if (subscribed) return
  subscribed = true
  const bridge = window.ember
  if (!bridge?.aiOnStream) return
  bridge.aiOnStream((raw) => {
    const ev = raw as { requestId?: string; type?: string; delta?: string } | null
    if (!ev?.requestId) return
    const cb = listeners.get(ev.requestId)
    if (!cb) return
    if (ev.type === 'delta' && typeof ev.delta === 'string') {
      cb(ev.delta)
    }
  })
}

/** 发一次 IPC 调用并解包信封 */
async function call<T>(method: string, ...args: unknown[]): Promise<T> {
  const bridge = window.ember
  if (!bridge?.aiInvoke) throw new Error(NO_BRIDGE)
  const res = await bridge.aiInvoke(method, args)
  if (!res.ok) throw new Error(res.error)
  return res.data as T
}

/** 创建走 IPC 的 AI 服务 */
export function createIpcAi(): AiService {
  ensureSubscribed()
  return {
    async chat(request: AiChatRequest, onDelta?: (delta: string) => void): Promise<AiChatResult> {
      if (onDelta) listeners.set(request.requestId, onDelta)
      try {
        return await call<AiChatResult>('chat', request)
      } finally {
        listeners.delete(request.requestId)
      }
    },
    cancel: (requestId) => call<void>('cancel', requestId)
  }
}
