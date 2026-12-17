/**
 * AI 服务接口（渲染层视角）。
 *
 * 第 14 期起接口统一到 `@shared/contracts/ai`：
 * 渲染层与主进程共用同一份契约（一次问答 = 请求对象 + 流式回调 → 结果对象），
 * 这里只是把契约转出，保持页面侧 import 路径不变。
 */

export type { AiService, AiChatRequest, AiChatResult, StreamCallback } from '@shared/contracts/ai'
