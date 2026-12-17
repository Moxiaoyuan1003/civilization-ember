/**
 * 入树建议生成（第 16 期 treeing 阶段，主进程）。
 *
 * 设计原则：**只建议、不自动改树**。
 * 技术树是全局共享数据，一次错误的自动写入会污染整棵树；所以这里生成的
 * 建议写进 `tree_suggestions` 表，等用户在技术树页的"入树建议"面板里
 * 逐条采纳/忽略，采纳时才真正写 tech_nodes / tech_edges。
 *
 * 两条生成路径：
 * 1. **AI 路径**：配了真模型（cloud/local）时，把载体标题/摘要/正文节选
 *    与现有技术树节点清单喂给模型，让它输出 JSON 建议数组；
 * 2. **确定性启发式**：没配模型 / AI 调用失败 / 输出解析不出来时兜底，
 *    保证核心功能脱离 AI 也能成立（标题/标签匹配现有节点 + 关键词猜层）。
 */

import type { Database } from 'node-sqlite3-wasm'
import type { TreeSuggestion } from '@shared/types/treeing'
import type { LayerLevel } from '@shared/types/layer'
import { buildChatUrl, getCurrentSettings } from '../settings/service'
import { streamChatCompletion } from '../ai/sse'
import { rowHelpers, type Row } from '../storage/rowmap'

/** 生成建议时喂给模型的正文节选上限（字符数） */
const EXCERPT_LIMIT = 1200

/** AI 调用超时（毫秒）——treeing 是后台阶段，不能无限等 */
const AI_TIMEOUT_MS = 30_000

/** 从载体标题里剥掉扩展名与常见分隔后缀，得到候选节点名 */
function cleanTitle(title: string): string {
  return title
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[（(【\[].*?[）)】\]]/g, '')
    .replace(/[—\-_:：·|].*$/, '')
    .trim()
}

/**
 * 按关键词猜层（启发式兜底用；猜错也没关系，用户可以改）。
 * 关键词与 `src/shared/types/layer.ts` 的七层定义对齐：
 * L0 生存 / L1 物质 / L2 工程 / L3 能源 / L4 信息 / L5 计算 / L6 元层。
 */
const LAYER_KEYWORDS: [RegExp, LayerLevel][] = [
  [/取火|钻木|火种|石器|狩猎|采集|住所|制衣|缝制/, 0],
  [/制陶|陶器|青铜|冶炼|金属|纺织|采矿|农耕|农业|种植|畜牧|驯化|灌溉/, 1],
  [/机械|齿轮|杠杆|滑轮|结构|桥梁|建筑|动力传动|精密制造/, 2],
  [/蒸汽|电力|电磁|内燃|核能|能源|煤炭|石油|发电/, 3],
  [/印刷|造纸|电报|电话|通信|无线电|互联网|信息|记录/, 4],
  [/计算机|软件|算法|人工智能|芯片|半导体|编程/, 5],
  [/文字|书写|数学|历法|天文|科学方法/, 6]
]

function guessLayer(text: string): LayerLevel {
  for (const [re, layer] of LAYER_KEYWORDS) if (re.test(text)) return layer
  return 3
}

/** 给一条建议生成稳定 id（同载体+节点名去重） */
function suggestionId(carrierId: string, nodeName: string): string {
  let h = 0
  const s = `${carrierId}::${nodeName}`
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return `ts-${Math.abs(h).toString(36)}`
}

/** 载体的正文节选（取前几段；没有文档就返回空串） */
function excerptOf(db: Database, carrierId: string): string {
  try {
    const row = db.get(`SELECT pages FROM documents WHERE carrier_id = ?`, [carrierId]) as Row | null
    if (!row) return ''
    const pages = rowHelpers.parseJson<{ paragraphs?: string[] }[]>(row.pages, [])
    const text = pages
      .slice(0, 3)
      .flatMap((p) => p.paragraphs ?? [])
      .join('\n')
    return text.slice(0, EXCERPT_LIMIT)
  } catch {
    return ''
  }
}

/** 现有技术树节点清单（给 AI 和启发式匹配用） */
function listNodes(db: Database): { id: string; name: string; layer: number }[] {
  const rows = db.all(`SELECT id, name, layer FROM tech_nodes`) as Row[]
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    layer: Number(r.layer) || 0
  }))
}

/** 已有待确认建议的 (carrierId, nodeName) 集合（去重） */
function pendingKeys(db: Database): Set<string> {
  const rows = db.all(`SELECT carrier_id, node_name FROM tree_suggestions WHERE status = 'pending'`) as Row[]
  return new Set(rows.map((r) => `${String(r.carrier_id)}::${String(r.node_name)}`))
}

/* ============================ 启发式路径 ============================ */

function heuristicSuggestions(
  carrierId: string,
  carrierTitle: string,
  description: string,
  tags: string[],
  nodes: { id: string; name: string; layer: number }[]
): Omit<TreeSuggestion, 'id' | 'status' | 'createdAt' | 'carrierId' | 'carrierTitle' | 'source'>[] {
  const out: Omit<TreeSuggestion, 'id' | 'status' | 'createdAt' | 'carrierId' | 'carrierTitle' | 'source'>[] = []
  const seen = new Set<string>()
  const title = cleanTitle(carrierTitle)
  const haystack = `${carrierTitle} ${description} ${tags.join(' ')}`

  // 1. 标题/标签与现有节点名互相包含 → 建议给该节点补引用
  for (const n of nodes) {
    if (seen.has(n.name)) continue
    if (title.includes(n.name) || n.name.includes(title) || tags.some((t) => t.includes(n.name) || n.name.includes(t))) {
      seen.add(n.name)
      out.push({
        nodeName: n.name,
        layer: n.layer as LayerLevel,
        summary: `为「${n.name}」补充载体引用`,
        reason: `载体《${carrierTitle}》的标题或标签与节点「${n.name}」相关，建议作为它的参考资料。`,
        prerequisiteId: undefined,
        location: undefined
      })
    }
  }

  // 2. 没匹配上任何现有节点 → 用清洗后的标题新建一个节点建议
  if (out.length === 0 && title) {
    out.push({
      nodeName: title.slice(0, 24),
      layer: guessLayer(haystack),
      summary: description || `来自《${carrierTitle}》的知识节点`,
      reason: `载体《${carrierTitle}》没有匹配到现有节点，建议新建节点并挂上这份资料。`,
      prerequisiteId: undefined,
      location: undefined
    })
  }

  return out
}

/* ============================ AI 路径 ============================ */

/** 从模型输出里抠出 JSON 数组（容忍 ```json 代码块与前后废话） */
function extractJsonArray(text: string): unknown[] | null {
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(text.slice(start, end + 1))
    return Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

async function aiSuggestions(
  carrierId: string,
  carrierTitle: string,
  description: string,
  tags: string[],
  nodes: { id: string; name: string; layer: number }[],
  excerpt: string
): Promise<Omit<TreeSuggestion, 'id' | 'status' | 'createdAt' | 'carrierId' | 'carrierTitle' | 'source'>[] | null> {
  let settings
  try {
    settings = getCurrentSettings().ai
  } catch {
    return null
  }
  if (settings.provider === 'mock') return null
  if (settings.provider === 'cloud' && !settings.apiKey.trim()) return null

  const nodeList = nodes.map((n) => `- ${n.name}（层 ${n.layer}，id=${n.id}）`).join('\n')
  const userPrompt = [
    `载体标题：${carrierTitle}`,
    description ? `载体简介：${description}` : '',
    tags.length ? `标签：${tags.join('、')}` : '',
    excerpt ? `正文节选：\n${excerpt}` : '',
    `现有技术树节点：\n${nodeList || '（空）'}`,
    '',
    '请判断这个载体支撑了技术树里的哪些节点，或应该新建哪些节点。',
    '只输出一个 JSON 数组，每个元素形如：',
    '{"nodeName":"节点名","layer":0到6的整数,"summary":"一句话摘要","reason":"建议理由","prerequisiteId":"可选，前置节点的 id"}',
    '规则：优先复用现有节点名（nodeName 与现有节点完全一致即视为补引用）；最多 3 条；没有合适的就输出 []。'
  ]
    .filter(Boolean)
    .join('\n')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS)
  try {
    const url = buildChatUrl(settings.baseUrl)
    const text = await streamChatCompletion(
      url,
      settings.apiKey,
      {
        model: settings.model,
        temperature: settings.temperature,
        messages: [
          { role: 'system', content: '你是知识整理助手。只输出 JSON，不要输出解释。' },
          { role: 'user', content: userPrompt }
        ]
      },
      controller.signal,
      () => {}
    )
    const arr = extractJsonArray(text)
    if (!arr) return null
    const out: Omit<TreeSuggestion, 'id' | 'status' | 'createdAt' | 'carrierId' | 'carrierTitle' | 'source'>[] = []
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue
      const o = item as Record<string, unknown>
      const nodeName = typeof o.nodeName === 'string' ? o.nodeName.trim() : ''
      if (!nodeName) continue
      const layerRaw = Number(o.layer)
      const layer = (Number.isFinite(layerRaw) ? Math.min(6, Math.max(0, Math.round(layerRaw))) : 3) as LayerLevel
      const matched = nodes.find((n) => n.name === nodeName)
      out.push({
        nodeName,
        layer: matched ? (matched.layer as LayerLevel) : layer,
        summary: typeof o.summary === 'string' && o.summary.trim() ? o.summary.trim() : `来自《${carrierTitle}》`,
        reason: typeof o.reason === 'string' && o.reason.trim() ? o.reason.trim() : 'AI 建议',
        prerequisiteId:
          typeof o.prerequisiteId === 'string' && nodes.some((n) => n.id === o.prerequisiteId)
            ? o.prerequisiteId
            : undefined,
        location: undefined
      })
      if (out.length >= 3) break
    }
    return out
  } catch (err) {
    console.warn('[treeing] AI 建议失败，回退启发式：', err instanceof Error ? err.message : err)
    return null
  } finally {
    clearTimeout(timer)
  }
}

/* ============================ 对外入口 ============================ */

/**
 * 为某个载体生成入树建议并落库（去重）。
 *
 * 返回本次新写入的建议（已存在的 pending / 已采纳的同名节点不再重复建议）。
 * 任何异常都在内部吞掉并回退启发式——treeing 失败不该让整个摄取任务失败。
 */
export async function suggestNodesForCarrier(db: Database, carrierId: string): Promise<TreeSuggestion[]> {
  const row = db.get(`SELECT * FROM carriers WHERE id = ?`, [carrierId]) as Row | null
  if (!row) return []

  const carrierTitle = String(row.title ?? '')
  const description = row.description == null ? '' : String(row.description)
  const tags = rowHelpers.parseJson<string[]>(row.tags, [])
  const nodes = listNodes(db)
  const excerpt = excerptOf(db, carrierId)

  // AI 优先，失败/未配置回退启发式
  let raw = await aiSuggestions(carrierId, carrierTitle, description, tags, nodes, excerpt)
  let source: TreeSuggestion['source'] = 'ai'
  if (!raw || raw.length === 0) {
    raw = heuristicSuggestions(carrierId, carrierTitle, description, tags, nodes)
    source = 'heuristic'
  }

  const existingNames = new Set(nodes.map((n) => n.name))
  const pending = pendingKeys(db)
  const now = new Date().toISOString()
  const created: TreeSuggestion[] = []

  for (const s of raw) {
    if (!s.nodeName) continue
    const id = suggestionId(carrierId, s.nodeName)
    const key = `${carrierId}::${s.nodeName}`
    if (pending.has(key)) continue
    // 已采纳过的同名节点不重复建议（但补引用类建议在采纳前允许）
    const alreadyAccepted = db.get(
      `SELECT 1 AS x FROM tree_suggestions WHERE carrier_id = ? AND node_name = ? AND status = 'accepted'`,
      [carrierId, s.nodeName]
    ) as Row | null
    if (alreadyAccepted) continue
    if (existingNames.has(s.nodeName) && pending.has(key)) continue

    const suggestion: TreeSuggestion = {
      id,
      carrierId,
      carrierTitle,
      nodeName: s.nodeName,
      layer: s.layer,
      summary: s.summary,
      reason: s.reason,
      prerequisiteId: s.prerequisiteId,
      location: s.location,
      status: 'pending',
      source,
      createdAt: now
    }
    db.run(
      `INSERT INTO tree_suggestions (id, carrier_id, carrier_title, node_name, layer,
                                     summary, reason, prerequisite_id, location,
                                     status, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
      [
        suggestion.id,
        suggestion.carrierId,
        suggestion.carrierTitle,
        suggestion.nodeName,
        suggestion.layer,
        suggestion.summary,
        suggestion.reason,
        suggestion.prerequisiteId ?? null,
        suggestion.location ?? null,
        suggestion.status,
        suggestion.source,
        suggestion.createdAt
      ]
    )
    pending.add(key)
    created.push(suggestion)
  }

  return created
}
