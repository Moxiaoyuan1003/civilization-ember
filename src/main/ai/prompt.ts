/**
 * AI 提示词与上下文拼装（主进程）。
 *
 * 三种预设模式 = 同一套模型能力 + 三套系统提示词 + 三份注入材料：
 * - navigate（导航）：把技术树的节点与依赖关系喂给模型，让它算链路；
 * - qa（断代问答）：把检索命中的载体片段喂给模型，让它"据火种库回答"；
 * - curate（策展补漏）：把缺口清单喂给模型，让它给补漏建议。
 *
 * 为什么提示词放主进程：模型调用在主进程，提示词跟着走，
 * 渲染层不需要知道"怎么问模型"，换提示词也不用动界面。
 */

import type { AiContext, ChatMessage, ChatMode } from '@shared/types/chat'
import type { Carrier, Citation, SearchHit } from '@shared/types/carrier'
import type { TechGap, TechTree } from '@shared/types/techTree'

/** 一段注入材料（标题 + 正文） */
export interface PromptMaterial {
  title: string
  body: string
}

/** 三种模式的系统提示词 */
const SYSTEM_PROMPTS: Record<ChatMode, string> = {
  navigate: [
    '你是「文明火种」的 AI 问路者，负责在技术树上为用户规划一条从零到目标的可行链路。',
    '规则：',
    '1. 只能依据下面给出的技术树节点与依赖关系来规划，不要编造不存在的节点。',
    '2. 用编号步骤输出链路，每一步写清节点名、所属层级、依赖的前置节点。',
    '3. 如果链路中间有缺口（缺前置节点或缺引用载体），在末尾单独列「缺口提示」。',
    '4. 用中文回答，简洁、可执行，不要客套。'
  ].join('\n'),
  qa: [
    '你是「文明火种」的 AI 问路者，负责回答用户关于技术与工艺的问题。',
    '规则：',
    '1. 优先依据下面给出的「火种库检索片段」回答；片段里没有的内容，明确说「火种库里没找到依据」，不要编造。',
    '2. 回答末尾用「出处：」列出你用到的片段位置（书名/页码或视频时间戳）。',
    '3. 用中文回答，先给结论再展开，不要客套。'
  ].join('\n'),
  curate: [
    '你是「文明火种」的 AI 策展助手，负责扫描技术树并报告缺口。',
    '规则：',
    '1. 依据下面给出的缺口清单，逐条说明缺什么、为什么重要、建议补哪类载体（书/视频/网页）。',
    '2. 不要编造清单之外的缺口。',
    '3. 用中文回答，按优先级排序，不要客套。'
  ].join('\n')
}

/** 取某模式的系统提示词 */
export function systemPromptFor(mode: ChatMode): string {
  return SYSTEM_PROMPTS[mode]
}

/** 把检索命中拼成材料文本 */
export function formatHits(hits: SearchHit[], carrierMap: Map<string, Carrier>): string {
  if (hits.length === 0) return '（火种库检索无命中）'
  return hits
    .map((h, i) => {
      const c = carrierMap.get(h.carrierId)
      const name = c ? `《${c.title}》` : h.carrierId
      return `[${i + 1}] ${name} ${h.location}：${h.snippet}`
    })
    .join('\n')
}

/** 把技术树拼成材料文本（只给节点名、层级、依赖，控制长度） */
export function formatTree(tree: TechTree): string {
  const nodeLines = tree.nodes
    .map((n) => `- ${n.name}（${n.id}，L${n.layer}）${n.summary ? '：' + n.summary : ''}`)
    .join('\n')
  const edgeLines = tree.edges.map((e) => `- ${e.from} → ${e.to}`).join('\n')
  return `节点：\n${nodeLines}\n依赖边：\n${edgeLines || '（无）'}`
}

/** 把缺口清单拼成材料文本 */
export function formatGaps(gaps: TechGap[], tree: TechTree): string {
  if (gaps.length === 0) return '（技术树当前没有缺口）'
  const nameOf = new Map(tree.nodes.map((n) => [n.id, n.name]))
  return gaps
    .map((g, i) => {
      const name = nameOf.get(g.nodeId) ?? g.nodeId
      return `${i + 1}. [${g.kind}] ${name}：${g.message}`
    })
    .join('\n')
}

/** 把上下文（来自技术树/图书馆的跳转）拼成一行说明 */
export function formatContext(ctx: AiContext | undefined): string {
  if (!ctx) return ''
  const parts: string[] = []
  if (ctx.nodeId) parts.push(`技术树节点 ${ctx.nodeId}`)
  if (ctx.carrierId) parts.push(`载体 ${ctx.carrierId}`)
  if (ctx.location) parts.push(`位置 ${ctx.location}`)
  return parts.length > 0 ? `（用户当前上下文：${parts.join('，')}）` : ''
}

/**
 * 拼装发给模型的 messages 数组。
 *
 * @param mode 预设模式
 * @param prompt 用户输入
 * @param materials 注入材料（检索片段 / 技术树 / 缺口清单）
 * @param context 跳转带入的上下文
 * @param history 历史消息（只取最近若干条，控制 token）
 */
export function buildMessages(
  mode: ChatMode,
  prompt: string,
  materials: PromptMaterial[],
  context?: AiContext,
  history?: ChatMessage[]
): { role: 'system' | 'user' | 'assistant'; content: string }[] {
  const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = []

  // 系统提示词 + 注入材料 + 上下文，合成一条 system 消息
  let system = systemPromptFor(mode)
  const ctxLine = formatContext(context)
  if (ctxLine) system += `\n\n${ctxLine}`
  for (const m of materials) {
    system += `\n\n### ${m.title}\n${m.body}`
  }
  messages.push({ role: 'system', content: system })

  // 历史消息（最多取最近 10 条，避免 token 爆掉）
  const recent = (history ?? []).slice(-10)
  for (const h of recent) {
    if (h.role === 'user' || h.role === 'assistant') {
      messages.push({ role: h.role, content: h.content })
    }
  }

  messages.push({ role: 'user', content: prompt })
  return messages
}

/** 把检索命中转成出处（Citation） */
export function hitsToCitations(hits: SearchHit[]): Citation[] {
  return hits.map((h) => ({ carrierId: h.carrierId, location: h.location, note: h.snippet }))
}
