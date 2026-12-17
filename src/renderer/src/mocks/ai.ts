/**
 * Mock AI 服务（渲染层兜底）。
 *
 * 第 14 期起 AI 真实现搬到了主进程（`src/main/ai/`），这个 Mock 只在
 * 没有主进程桥接时兜底（比如直接用浏览器开渲染层页面）。
 * 契约与主进程一致：chat(request, onDelta) → { content, citations, model }。
 */

import type { AiService, AiChatRequest, AiChatResult } from '@shared/contracts/ai'
import type { ChatMode } from '@shared/types/chat'
import type { Citation } from '@shared/types/carrier'

/** 延迟一小段再逐段返回，模拟真实流式节奏 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 按模式返回预设回答 */
function answerFor(mode: ChatMode, prompt: string): string {
  switch (mode) {
    case 'navigate':
      return `这是从零到目标的可行链路：\n` +
        `1. 取火（L0）——先掌握生火\n` +
        `2. 木炭烧制（L0）——获得高温燃料\n` +
        `3. 冶铁（L1）——炼出铁材\n` +
        `4. 机械传动（L2）——造出连杆曲柄\n` +
        `5. 蒸汽机（L3）——组装成机\n\n` +
        `缺口提示：冶铁依赖鼓风，当前鼓风节点缺引用载体。`
    case 'curate':
      return `已扫描技术树，发现以下缺口：\n` +
        `1. 节点「鼓风」缺引用载体（missing-citation）\n` +
        `2. 节点「淬火」缺前置节点「冶铁」的引用（missing-prerequisite）\n\n` +
        `建议补一本《风箱与鼓风装置》或相关视频。`
    case 'qa':
    default:
      return `关于「${prompt}」，据火种库检索：` +
        `淬火让铁变硬，是因为烧红的铁快速冷却时内部形成更硬的马氏体组织。` +
        `详见《冶金原理》P156 与《冶铁工艺口述史》01:10。`
  }
}

/** 按模式给预设出处（演示数据） */
function citationsFor(mode: ChatMode): Citation[] {
  if (mode === 'navigate') {
    return [
      { carrierId: 'c-book-steam', location: 'P1', note: '蒸汽机原理总论' },
      { carrierId: 'c-book-metallurgy', location: 'P88', note: '金属材料与连杆' }
    ]
  }
  if (mode === 'curate') {
    return [
      { carrierId: 'c-audio-iron', location: '01:10', note: '鼓风与风箱口述' },
      { carrierId: 'c-web-charcoal', location: '§2', note: '燃料与高温来源' }
    ]
  }
  return [
    { carrierId: 'c-book-metallurgy', location: 'P156', note: '淬火与马氏体' }
  ]
}

export function createMockAi(): AiService {
  return {
    async chat(request: AiChatRequest, onDelta?: (delta: string) => void): Promise<AiChatResult> {
      const full = answerFor(request.mode, request.prompt)

      // 流式：按小块逐段推送
      if (onDelta) {
        const chunkSize = 4
        for (let i = 0; i < full.length; i += chunkSize) {
          onDelta(full.slice(i, i + chunkSize))
          await delay(12)
        }
      }
      return { content: full, citations: citationsFor(request.mode), model: 'mock' }
    },
    async cancel(): Promise<void> {
      // Mock 无需取消（流式很快跑完）
    }
  }
}
