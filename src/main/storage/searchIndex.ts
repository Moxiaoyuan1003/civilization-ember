/**
 * 全文检索索引（主进程）。
 *
 * 为什么不用 SQLite FTS5：FTS5 内置的 unicode61 分词器不切中文，
 * 整句会被当成一个词，「淬火」搜不到「淬火为什么变硬」。
 * 这里自建倒排表（search_docs + search_postings），中文按 bigram 切分，
 * 打分用 BM25 —— 不依赖词典，也不会把整句当一个词。
 *
 * 三个入口：
 * - indexCarrier(db, carrierId)：把一个载体的正文/转写/元信息重新切词入索引（先清后写，可重入）。
 * - removeCarrierIndex(db, carrierId)：删除某载体的全部索引条目。
 * - searchIndex(db, query)：按 BM25 检索，每个载体只保留最高分的一条命中。
 *
 * 索引里存了原文（search_docs.text），所以搜索结果能直接给出高亮片段，
 * 不用再回查 documents / transcripts 表。
 */

import type { Database } from 'node-sqlite3-wasm'
import type { SearchHit, Transcript } from '@shared/types/carrier'
import type { DocPage } from '@shared/types/book'
import { transcriptFromRow, rowHelpers, type Row } from './rowmap'

/** 单个文档最多保留的词项数（防超长页面把内存撑爆） */
const MAX_TERMS_PER_DOC = 4000

/** 倒排表里一条文档记录（写库前的中间结构） */
interface IndexDoc {
  location: string
  source: 'fulltext' | 'semantic'
  text: string
  length: number
}

/**
 * 中文 bigram 切分 + 拉丁词整体切分。
 *
 * 规则：
 * - 连续汉字段落 → 每两个相邻汉字组成一个 bigram（长度 1 的汉字保留单字）；
 * - 连续字母/数字 → 整个词（小写）作为一个词项；
 * - 其它标点空白直接丢弃。
 */
export function tokenize(text: string): string[] {
  const terms: string[] = []
  const lower = text.toLowerCase()
  let cjk = ''
  let word = ''

  const flushCjk = (): void => {
    if (!cjk) return
    if (cjk.length === 1) {
      terms.push(cjk)
    } else {
      for (let i = 0; i < cjk.length - 1; i++) terms.push(cjk.slice(i, i + 2))
    }
    cjk = ''
  }
  const flushWord = (): void => {
    if (word) {
      terms.push(word)
      word = ''
    }
  }

  for (const ch of lower) {
    if (/[\u4e00-\u9fff]/.test(ch)) {
      flushWord()
      cjk += ch
    } else if (/[a-z0-9]/.test(ch)) {
      flushCjk()
      word += ch
    } else {
      flushCjk()
      flushWord()
    }
  }
  flushCjk()
  flushWord()
  return terms
}

/** 把词项列表压缩成 { term → tf }，并按上限截断 */
function countTerms(terms: string[]): Map<string, number> {
  const tf = new Map<string, number>()
  for (const t of terms.slice(0, MAX_TERMS_PER_DOC)) {
    tf.set(t, (tf.get(t) ?? 0) + 1)
  }
  return tf
}

/** 秒 -> mm:ss（与 repository.ts 的 formatSec 保持一致） */
function formatSec(sec: number): string {
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/**
 * 重建一个载体的索引。
 *
 * 数据来源：
 * - documents 表：每页一段（location=P<页码>）
 * - transcripts 表：每句一段（location=mm:ss）
 * - carriers 表：标题/描述/作者（location 用默认位置，标题命中也能搜到）
 *
 * 先删后写，包在事务里：索引失败不会留下半截数据。
 */
export function indexCarrier(db: Database, carrierId: string): number {
  const now = new Date().toISOString()
  const docs: IndexDoc[] = []

  const carrierRow = db.get(`SELECT * FROM carriers WHERE id = ?`, [carrierId]) as Row | null
  if (!carrierRow) return 0

  // 标题/描述/作者：让「书名」也能被搜到。
  // 位置标成「题名」而不是 P1，避免标题命中被误显示成"第 1 页命中"。
  const metaText = [
    String(carrierRow.title ?? ''),
    String(carrierRow.description ?? ''),
    rowHelpers.parseJson<string[]>(String(carrierRow.authors ?? '[]'), []).join(' ')
  ]
    .filter(Boolean)
    .join(' ')
  if (metaText.trim()) {
    docs.push({
      location: '题名',
      source: 'fulltext',
      text: metaText,
      length: tokenize(metaText).length
    })
  }

  // 正文：按页
  const docRow = db.get(`SELECT pages FROM documents WHERE carrier_id = ?`, [carrierId]) as Row | null
  if (docRow) {
    const pages = rowHelpers.parseJson<DocPage[]>(String(docRow.pages ?? '[]'), [])
    for (const page of pages) {
      const text = page.paragraphs.join('\n').trim()
      if (!text) continue
      docs.push({
        location: `P${page.pageNo}`,
        source: 'fulltext',
        text,
        length: tokenize(text).length
      })
    }
  }

  // 转写：按句
  const tRow = db.get(`SELECT * FROM transcripts WHERE carrier_id = ?`, [carrierId]) as Row | null
  if (tRow) {
    const transcript: Transcript = transcriptFromRow(tRow)
    for (const seg of transcript.segments) {
      const text = seg.text.trim()
      if (!text) continue
      docs.push({
        location: formatSec(seg.startSec),
        source: 'fulltext',
        text,
        length: tokenize(text).length
      })
    }
  }

  db.exec('BEGIN')
  try {
    db.run(`DELETE FROM search_postings WHERE doc_id IN (SELECT id FROM search_docs WHERE carrier_id = ?)`, [carrierId])
    db.run(`DELETE FROM search_docs WHERE carrier_id = ?`, [carrierId])

    for (const d of docs) {
      db.run(
        `INSERT INTO search_docs (carrier_id, source, location, text, length, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [carrierId, d.source, d.location, d.text, d.length, now]
      )
      const idRow = db.get(`SELECT last_insert_rowid() AS id`) as { id: number } | null
      const docId = Number(idRow?.id ?? 0)
      if (!docId) continue
      const tf = countTerms(tokenize(d.text))
      for (const [term, count] of tf) {
        db.run(`INSERT INTO search_postings (term, doc_id, tf) VALUES (?, ?, ?)`, [term, docId, count])
      }
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return docs.length
}

/** 删除某载体的全部索引条目 */
export function removeCarrierIndex(db: Database, carrierId: string): void {
  db.run(`DELETE FROM search_postings WHERE doc_id IN (SELECT id FROM search_docs WHERE carrier_id = ?)`, [carrierId])
  db.run(`DELETE FROM search_docs WHERE carrier_id = ?`, [carrierId])
}

/** BM25 参数（业界常用默认值） */
const K1 = 1.2
const B = 0.75

/**
 * 按 BM25 检索。
 *
 * 查询词也走同一套分词：中文 bigram + 拉丁词。
 * 每个载体只保留最高分的一条命中（避免一本书刷满结果列表），
 * 命中位置直接用索引里的 location。
 */
export function searchIndex(db: Database, query: string, limit = 50): SearchHit[] {
  const rawTerms = [...new Set(tokenize(query))]
  if (!rawTerms.length) return []

  // 单字查询（如「铁」）在 bigram 索引里查不到：
  // 索引只存相邻两字（铁是 / 铁的），所以把单字展开成所有含它的 bigram 词条。
  // 不展开的话，用户搜一个字会得到"没有找到相关内容"，看起来像索引坏了。
  const expandTerm = (t: string): string[] => {
    if (t.length >= 2) return [t]
    const rows = db.all(
      `SELECT DISTINCT term FROM search_postings WHERE term LIKE ? OR term LIKE ?`,
      [`${t}%`, `%${t}`]
    ) as Row[]
    return rows.map((r) => String(r.term))
  }
  const expanded = new Map<string, string[]>()
  for (const t of rawTerms) expanded.set(t, expandTerm(t))
  const terms = [...new Set([...expanded.values()].flat())]
  if (!terms.length) return []

  // 全库文档数与平均长度（BM25 的统计量）
  const statRow = db.get(`SELECT COUNT(*) AS n, COALESCE(AVG(length), 0) AS avg FROM search_docs`) as
    | { n: number; avg: number }
    | null
  const N = Number(statRow?.n) || 0
  const avgdl = Number(statRow?.avg) || 1
  if (N === 0) return []

  // 每个词项的 df（出现过的文档数）
  const dfRows = db.all(
    `SELECT term, COUNT(*) AS df FROM search_postings WHERE term IN (${terms.map(() => '?').join(',')}) GROUP BY term`,
    terms
  ) as Row[]
  const dfMap = new Map<string, number>()
  for (const r of dfRows) dfMap.set(String(r.term), Number(r.df))

  // 取候选文档（包含任意查询词的文档）
  const candidateRows = db.all(
    `SELECT p.doc_id AS doc_id, p.term AS term, p.tf AS tf, d.carrier_id AS carrier_id,
            d.source AS source, d.location AS location, d.text AS text, d.length AS length
     FROM search_postings p JOIN search_docs d ON d.id = p.doc_id
     WHERE p.term IN (${terms.map(() => '?').join(',')})`,
    terms
  ) as Row[]

  // 累加 BM25 分数（按 doc_id 聚合）
  const scores = new Map<number, { score: number; carrierId: string; location: string; text: string; source: string }>()
  for (const r of candidateRows) {
    const docId = Number(r.doc_id)
    const term = String(r.term)
    const tf = Number(r.tf)
    const length = Number(r.length)
    const df = dfMap.get(term) ?? 0
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
    // 单字展开时一个 bigram 的命中权重减半：避免「铁」把「铁是」的分数算成整词匹配
    const single = rawTerms.some((t) => t.length === 1 && (term.startsWith(t) || term.endsWith(t)))
    const score = (single ? 0.5 : 1) * idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * length) / avgdl)))
    const prev = scores.get(docId)
    if (prev) {
      prev.score += score
    } else {
      scores.set(docId, {
        score,
        carrierId: String(r.carrier_id),
        location: String(r.location),
        text: String(r.text),
        source: String(r.source)
      })
    }
  }

  // 每个载体只留最高分的一条
  const bestByCarrier = new Map<string, SearchHit>()
  for (const s of scores.values()) {
    const hit: SearchHit = {
      carrierId: s.carrierId,
      location: s.location,
      snippet: makeSnippet(s.text, terms),
      score: s.score,
      source: s.source === 'semantic' ? 'semantic' : 'fulltext'
    }
    const prev = bestByCarrier.get(s.carrierId)
    if (!prev || hit.score > prev.score) bestByCarrier.set(s.carrierId, hit)
  }

  return [...bestByCarrier.values()].sort((a, b) => b.score - a.score).slice(0, limit)
}

/** 从原文里截一段包含命中词的片段（给结果列表显示） */
function makeSnippet(text: string, terms: string[]): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= 120) return flat
  const lower = flat.toLowerCase()
  let pos = -1
  for (const t of terms) {
    pos = lower.indexOf(t)
    if (pos >= 0) break
  }
  if (pos < 0) return flat.slice(0, 120) + '…'
  const start = Math.max(0, pos - 30)
  const end = Math.min(flat.length, pos + 90)
  return (start > 0 ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '')
}
