/**
 * AI 服务实现（主进程）。
 *
 * 第 14 期把 AI 从渲染层 Mock 换成主进程真实现：
 * - provider='mock'：不联网，按模式返回预置回答（流式分块推给界面），
 *   用于没有 API Key 时跑通界面与链路；
 * - provider='cloud' / 'local'：走 OpenAI 兼容协议（DeepSeek / Ollama / vLLM 都能用），
 *   用 SSE 流式读取增量文本（解析器在 ./sse.ts）。
 *
 * 材料注入（提示词见 ./prompt.ts）：
 * - qa：先检索火种库（storage.searchCarriers），把命中片段喂给模型，出处=命中位置；
 * - navigate：把技术树节点与依赖喂给模型；
 * - curate：把缺口清单（detectGaps）喂给模型。
 *
 * 注意：所有材料都来自本地真实数据，模型只负责组织语言；
 * 检索/技术树/缺口检测本身不依赖 AI，AI 挂掉核心功能照常可用。
 */

import type {
  AiChatRequest,
  AiChatResult,
  AiService,
  StreamCallback
} from '@shared/contracts/ai'
import type { Carrier, Citation } from '@shared/types/carrier'
import { buildChatUrl, getCurrentSettings } from '../settings/service'
import { getStorage } from '../storage/database'
import { detectGaps } from '@shared/lib/gaps'
import { streamChatCompletion } from './sse'
import {
  buildMessages,
  formatGaps,
  formatHits,
  formatTree,
  hitsToCitations,
  type PromptMaterial
} from './prompt'

/** 进行中的请求（requestId → 中止控制器），用于取消 */
const inflight = new Map<string, AbortController>()

/** 把检索命中的载体取出来（给提示词显示标题用） */
async function loadCarrierMap(ids: string[]): Promise<Map<string, Carrier>> {
  const map = new Map<string, Carrier>()
  const { storage } = getStorage()
  for (const id of ids) {
    const c = await storage.getCarrier(id)
    if (c) map.set(id, c)
  }
  return map
}

/** 按模式准备注入材料与最终出处 */
async function prepareMaterials(
  request: AiChatRequest
): Promise<{ materials: PromptMaterial[]; citations: Citation[] }> {
  const { storage } = getStorage()

  if (request.mode === 'qa') {
    // 断代问答：检索火种库
    const hits = (await storage.searchCarriers(request.prompt)).slice(0, 5)
    const map = await loadCarrierMap(hits.map((h) => h.carrierId))
    return {
      materials: [{ title: '火种库检索片段', body: formatHits(hits, map) }],
      citations: hitsToCitations(hits.slice(0, 3))
    }
  }

  const tree = await storage.getTechTree()

  if (request.mode === 'navigate') {
    // 导航：技术树 + 已有引用
    const citations: Citation[] = []
    for (const n of tree.nodes) {
      for (const c of n.citations) {
        if (
          citations.length < 3 &&
          !citations.some((x) => x.carrierId === c.carrierId && x.location === c.location)
        ) {
          citations.push(c)
        }
      }
    }
    return {
      materials: [{ title: '技术树', body: formatTree(tree) }],
      citations
    }
  }

  // curate：缺口清单 + 缺口节点的已有引用
  // 带上火种库现有载体 id，才能查出"引用悬空"这一类缺口
  const carriers = await storage.listCarriers()
  const gaps = detectGaps(tree, new Set(carriers.map((c) => c.id)))
  const citations: Citation[] = []
  for (const g of gaps) {
    const node = tree.nodes.find((n) => n.id === g.nodeId)
    for (const c of node?.citations ?? []) {
      if (
        citations.length < 3 &&
        !citations.some((x) => x.carrierId === c.carrierId && x.location === c.location)
      ) {
        citations.push(c)
      }
    }
  }
  return {
    materials: [{ title: '技术树缺口清单', body: formatGaps(gaps, tree) }],
    citations
  }
}

/** 按模式返回预置回答（provider=mock 用） */
function mockAnswer(mode: AiChatRequest['mode'], prompt: string): string {
  switch (mode) {
    case 'navigate':
      return '从零到目标的可行链路：\n1. 取火（L0）——先掌握生火\n2. 木炭烧制（L0）——获得高温燃料\n3. 冶铁（L1）——炼出铁材\n4. 机械传动（L2）——造出连杆曲柄\n5. 蒸汽机（L3）——组装成机\n\n缺口提示：冶铁依赖鼓风，当前鼓风节点缺引用载体。'
    case 'curate':
      return '已扫描技术树，发现以下缺口：\n1. 节点「鼓风」缺引用载体\n2. 节点「淬火」缺前置节点「冶铁」的引用\n\n建议补一本《风箱与鼓风装置》或相关视频。'
    case 'qa':
    default:
      return `关于「${prompt}」，据火种库检索：淬火让铁变硬，是因为烧红的铁快速冷却时内部形成更硬的马氏体组织。详见《冶金原理》P156 与《冶铁工艺口述史》01:10。`
  }
}

/** 流式返回 mock 文本 */
async function streamMock(text: string, onDelta: StreamCallback | undefined): Promise<void> {
  if (!onDelta) return
  const chunkSize = 4
  for (let i = 0; i < text.length; i += chunkSize) {
    onDelta(text.slice(i, i + chunkSize))
    await new Promise((r) => setTimeout(r, 8))
  }
}

/** AI 服务实现 */
export class AiServiceImpl implements AiService {
  async chat(request: AiChatRequest, onDelta?: StreamCallback): Promise<AiChatResult> {
    const settings = getCurrentSettings().ai

    // 先准备材料（检索/技术树/缺口），与 provider 无关
    const { materials, citations } = await prepareMaterials(request)

    if (settings.provider === 'mock') {
      const text = mockAnswer(request.mode, request.prompt)
      await streamMock(text, onDelta)
      return { content: text, citations, model: 'mock' }
    }

    // 真模型：拼 messages，走 SSE
    const messages = buildMessages(
      request.mode,
      request.prompt,
      materials,
      request.context,
      request.history
    )
    const url = buildChatUrl(settings.baseUrl)
    const controller = new AbortController()
    inflight.set(request.requestId, controller)
    try {
      const full = await streamChatCompletion(
        url,
        settings.apiKey,
        {
          model: settings.model,
          temperature: settings.temperature,
          messages
        },
        controller.signal,
        (delta) => onDelta?.(delta)
      )
      return { content: full, citations, model: settings.model }
    } finally {
      inflight.delete(request.requestId)
    }
  }

  async cancel(requestId: string): Promise<void> {
    const c = inflight.get(requestId)
    if (c) {
      c.abort()
      inflight.delete(requestId)
    }
  }
}
