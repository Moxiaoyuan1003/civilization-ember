/**
 * AI 服务契约（渲染层与主进程共用）。
 *
 * 第 14 期起，AI 调用搬到主进程：真实模型要联网、要读设置里的 API Key，
 * 这些都留在主进程更安全（渲染层不直接接触网络与密钥，Key 只在设置表单里出现）。
 *
 * 流式分两条路：
 * - `ai:invoke` 的 `chat`：发起一次问答，返回最终结果（正文 + 出处）；
 * - `ai:stream` 事件：主进程把增量文本一段段推给渲染层，实现"一个字一个字蹦"。
 *
 * 为什么不用 invoke 一次性返回：invoke 只能等 Promise 结束才回来，
 * 长回答会卡住整个气泡；流式必须走事件通道。
 */

import type { AiContext, ChatMessage, ChatMode } from '@shared/types/chat'
import type { Citation } from '@shared/types/carrier'

/** 流式增量回调 */
export type StreamCallback = (delta: string) => void

/** 一次问答请求（requestId 用于把流式事件和本次调用对上号） */
export interface AiChatRequest {
  requestId: string
  mode: ChatMode
  prompt: string
  context?: AiContext
  history?: ChatMessage[]
}

/** 一次问答的最终结果 */
export interface AiChatResult {
  /** 完整回答正文 */
  content: string
  /** 回答引用的出处（来自检索命中的真实载体，不再是硬编码） */
  citations: Citation[]
  /** 实际使用的模型名（mock 时为 'mock'） */
  model: string
}

/** 流式事件载荷（主进程 → 渲染层） */
export type AiStreamEvent =
  | { requestId: string; type: 'delta'; delta: string }
  | { requestId: string; type: 'done' }
  | { requestId: string; type: 'error'; error: string }

/** AI 服务契约（主进程实现，渲染层经 IPC 代理） */
export interface AiService {
  /**
   * 发起一次问答（流式增量走 ai:stream 事件；onDelta 由渲染层代理接上）。
   */
  chat(request: AiChatRequest, onDelta?: StreamCallback): Promise<AiChatResult>
  /** 取消进行中的问答（断开上游连接） */
  cancel(requestId: string): Promise<void>
}

/** IPC 通道名 */
export const AI_CHANNEL = 'ai:invoke'
/** 流式事件通道名 */
export const AI_STREAM_CHANNEL = 'ai:stream'

/** 方法白名单（主进程校验用） */
export const AI_METHODS = ['chat', 'cancel'] as const

export type AiMethod = (typeof AI_METHODS)[number]
