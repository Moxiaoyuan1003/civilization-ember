/**
 * SQLite 存储实现（主进程）。
 *
 * 这个类实现 `@shared/contracts/storage` 的 StorageService 接口，
 * 行为对齐第 0-7 期的内存版 Mock（过滤、排序、去重、级联删除的语义都照抄），
 * 这样渲染层的 8 个 store 一行都不用改，只是数据从"内存"变成"磁盘"。
 *
 * 关于 node-sqlite3-wasm 的注意事项：
 * - `db.prepare()` 得到的 Statement 必须手动 finalize，否则内存泄漏；
 *   本文件统一用 db.all/get/run 便捷方法（它们内部自动 finalize）。
 * - 它是 WASM 单实例，两个进程同时开同一个库文件会锁死 ——
 *   所以存储只能活在主进程，渲染进程走 IPC。
 */

import type { Database } from 'node-sqlite3-wasm'
import type { StorageService } from '@shared/contracts/storage'
import type { Carrier, CarrierFilter, CarrierSort, SearchHit, Transcript } from '@shared/types/carrier'
import type { TechTree } from '@shared/types/techTree'
import type { LayoutPreset } from '@shared/types/layout'
import type {
  Annotation,
  Favorite,
  MasteryRecord,
  ReadingProgress,
  User,
  UserPreferences
} from '@shared/types/user'
import type { ChatMessage, Conversation } from '@shared/types/chat'
import type { Bookmark } from '@shared/types/book'
import type { TreeSuggestion } from '@shared/types/treeing'
import type { LayerLevel } from '@shared/types/layer'
import { DEFAULT_PREFERENCES } from '@shared/types/user'
import {
  annotationFromRow,
  bookmarkFromRow,
  carrierFromRow,
  carrierToParams,
  conversationFromRow,
  favoriteFromRow,
  layoutPresetFromRow,
  masteryFromRow,
  messageFromRow,
  preferencesFromRow,
  readingProgressFromRow,
  rowHelpers,
  techTreeFromRows,
  treeSuggestionFromRow,
  transcriptFromRow,
  userFromRow,
  type Row
} from './rowmap'
import { searchIndex } from './searchIndex'

/** 默认单用户 ID（与一期 seed 一致；二期仍单用户，多用户是纯增量） */
const LOCAL_USER_ID = 'u-local'
const LOCAL_USER_NAME = '火种守护者'

export class SqliteStorage implements StorageService {
  constructor(private readonly db: Database) {}

  /* ============================ 载体 ============================ */

  async listCarriers(filter?: CarrierFilter, sort?: CarrierSort): Promise<Carrier[]> {
    const where: string[] = []
    const params: (string | number)[] = []

    if (filter?.type) {
      where.push('type = ?')
      params.push(filter.type)
    }
    if (filter?.tag) {
      // tags 是 JSON 数组文本，用 LIKE 粗筛（第 12 期做真索引时再改）
      where.push(`tags LIKE ?`)
      params.push(`%"${filter.tag}"%`)
    }
    if (filter?.keyword) {
      where.push(`(lower(title) LIKE ? OR lower(coalesce(description,'')) LIKE ? OR lower(coalesce(authors,'')) LIKE ?)`)
      const kw = `%${filter.keyword.toLowerCase()}%`
      params.push(kw, kw, kw)
    }

    const sql = `SELECT * FROM carriers
                 ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY created_at DESC`
    let list = (this.db.all(sql, params) as Row[]).map(carrierFromRow)

    // 排序在应用层做：progress 需要联表算阅读进度，title 要按中文/本地化比较
    switch (sort) {
      case 'title':
        list = list.sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'))
        break
      case 'size':
        list = list.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0))
        break
      case 'progress': {
        const rows = this.db.all(
          `SELECT carrier_id, percent FROM reading_progress WHERE user_id = ?`,
          [LOCAL_USER_ID]
        ) as Row[]
        const map = new Map(rows.map((r) => [String(r.carrier_id), Number(r.percent)]))
        list = list.sort((a, b) => (map.get(b.id) ?? -1) - (map.get(a.id) ?? -1))
        break
      }
      default:
        // recent：SQL 已按 created_at DESC 排好
        break
    }
    return list
  }

  async getCarrier(id: string): Promise<Carrier | null> {
    const row = this.db.get(`SELECT * FROM carriers WHERE id = ?`, [id]) as Row | null
    return row ? carrierFromRow(row) : null
  }

  async addCarrier(carrier: Carrier): Promise<Carrier> {
    const p = carrierToParams(carrier)
    this.db.run(
      `INSERT INTO carriers (id, title, type, format, authors, description, size_bytes,
                             duration_sec, cover_url, tags, content_hash, object_hash,
                             file_path, source_url, status, ingested_at, created_at)
       VALUES (:id, :title, :type, :format, :authors, :description, :size_bytes,
               :duration_sec, :cover_url, :tags, :content_hash, :object_hash,
               :file_path, :source_url, :status, :ingested_at, :created_at)
       ON CONFLICT(id) DO UPDATE SET
         title=excluded.title, type=excluded.type, format=excluded.format,
         authors=excluded.authors, description=excluded.description,
         size_bytes=excluded.size_bytes, duration_sec=excluded.duration_sec,
         cover_url=excluded.cover_url, tags=excluded.tags,
         content_hash=excluded.content_hash, object_hash=excluded.object_hash,
         file_path=excluded.file_path,
         source_url=excluded.source_url, status=excluded.status,
         ingested_at=excluded.ingested_at`,
      p
    )
    return carrier
  }

  /**
   * 搜索载体：走自建倒排索引 + BM25（第 12 期）。
   *
   * 索引由摄取流程的 indexing 阶段建立（见 ingest/runner.ts），
   * 种子数据的索引在首次建库/老库升级时补建（见 database.ts）。
   * 这里不再扫全表，直接查索引。
   */
  async searchCarriers(query: string): Promise<SearchHit[]> {
    const q = query.trim()
    if (!q) return []
    return searchIndex(this.db, q)
  }

  async getTranscript(carrierId: string): Promise<Transcript | null> {
    const row = this.db.get(`SELECT * FROM transcripts WHERE carrier_id = ?`, [carrierId]) as Row | null
    return row ? transcriptFromRow(row) : null
  }

  /* ============================ 技术树 ============================ */

  async getTechTree(): Promise<TechTree> {
    const nodes = this.db.all(`SELECT * FROM tech_nodes`) as Row[]
    const edges = this.db.all(`SELECT * FROM tech_edges`) as Row[]
    return techTreeFromRows(nodes, edges)
  }

  /* ============================ 入树建议（第 16 期） ============================ */

  async listTreeSuggestions(): Promise<TreeSuggestion[]> {
    const rows = this.db.all(
      `SELECT * FROM tree_suggestions ORDER BY created_at DESC`
    ) as Row[]
    return rows.map(treeSuggestionFromRow)
  }

  async saveTreeSuggestion(suggestion: TreeSuggestion): Promise<void> {
    this.db.run(
      `INSERT INTO tree_suggestions (id, carrier_id, carrier_title, node_name, layer,
                                     summary, reason, prerequisite_id, location,
                                     status, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         node_name=excluded.node_name, layer=excluded.layer, summary=excluded.summary,
         reason=excluded.reason, prerequisite_id=excluded.prerequisite_id,
         location=excluded.location, status=excluded.status`,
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
  }

  async deleteTreeSuggestion(id: string): Promise<void> {
    this.db.run(`DELETE FROM tree_suggestions WHERE id = ?`, [id])
  }

  /**
   * 采纳一条入树建议。
   *
   * 两种落法（按 nodeName 是否已在技术树里判断）：
   * - 已有同名节点：只补一条引用（同一载体重复采纳不重复加）；
   * - 没有：新建节点（id 用 `n-<建议id>` 保证幂等），挂本载体引用；
   *   若建议带了 prerequisiteId 且该前置节点存在，再连一条依赖边。
   * 最后把建议标 accepted。
   */
  async applyTreeSuggestion(id: string): Promise<void> {
    const row = this.db.get(`SELECT * FROM tree_suggestions WHERE id = ?`, [id]) as Row | null
    if (!row) throw new Error('入树建议不存在')
    const s = treeSuggestionFromRow(row)
    if (s.status === 'accepted') return

    // 默认引用位置：按载体类型给一个能打开的位置
    const carrierRow = this.db.get(`SELECT type FROM carriers WHERE id = ?`, [s.carrierId]) as
      | Row
      | null
    const ctype = carrierRow ? String(carrierRow.type) : ''
    const location =
      s.location ??
      (ctype === 'video' || ctype === 'audio'
        ? '00:00'
        : ctype === 'webpage'
          ? '§1'
          : 'P1')
    const citation = {
      carrierId: s.carrierId,
      location,
      note: s.reason || undefined
    }

    const existing = this.db.get(
      `SELECT * FROM tech_nodes WHERE name = ? LIMIT 1`,
      [s.nodeName]
    ) as Row | null

    if (existing) {
      const nodeId = String(existing.id)
      const citations = rowHelpers.parseJson<{ carrierId: string; location: string; note?: string }[]>(
        existing.citations,
        []
      )
      if (!citations.some((c) => c.carrierId === s.carrierId)) {
        citations.push(citation)
        this.db.run(`UPDATE tech_nodes SET citations = ? WHERE id = ?`, [
          JSON.stringify(citations),
          nodeId
        ])
      }
    } else {
      const nodeId = `n-${s.id}`
      const tags = JSON.stringify([s.carrierTitle])
      this.db.run(
        `INSERT INTO tech_nodes (id, name, layer, summary, description, is_transversal, citations, tags)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name, layer=excluded.layer, summary=excluded.summary,
           citations=excluded.citations`,
        [
          nodeId,
          s.nodeName,
          s.layer,
          s.summary,
          s.reason,
          JSON.stringify([citation]),
          tags
        ]
      )
      // 前置依赖边（前置节点必须真实存在，且不是自己）
      if (s.prerequisiteId && s.prerequisiteId !== nodeId) {
        const pre = this.db.get(`SELECT id FROM tech_nodes WHERE id = ?`, [s.prerequisiteId]) as
          | Row
          | null
        if (pre) {
          const edgeId = `e-${s.id}`
          this.db.run(
            `INSERT INTO tech_edges (id, from_node, to_node, note)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(id) DO NOTHING`,
            [edgeId, s.prerequisiteId, nodeId, s.reason || null]
          )
        }
      }
    }

    this.db.run(`UPDATE tree_suggestions SET status = 'accepted' WHERE id = ?`, [id])
  }

  /* ============================ 布局快照 ============================ */

  async listLayoutPresets(userId: string): Promise<LayoutPreset[]> {
    const rows = this.db.all(
      `SELECT * FROM layout_presets WHERE user_id IS NULL OR user_id = ? ORDER BY updated_at DESC`,
      [userId]
    ) as Row[]
    return rows.map(layoutPresetFromRow)
  }

  async saveLayoutPreset(preset: LayoutPreset): Promise<void> {
    this.db.run(
      `INSERT INTO layout_presets (id, name, is_system, user_id, positions, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, positions=excluded.positions, updated_at=excluded.updated_at`,
      [
        preset.id,
        preset.name,
        rowHelpers.boolToInt(preset.isSystem),
        preset.userId,
        JSON.stringify(preset.positions),
        preset.updatedAt
      ]
    )
  }

  /* ============================ 用户与偏好 ============================ */

  async getOrCreateUser(): Promise<User> {
    const row = this.db.get(`SELECT * FROM users WHERE id = ?`, [LOCAL_USER_ID]) as Row | null
    if (row) return userFromRow(row)
    const user: User = {
      id: LOCAL_USER_ID,
      name: LOCAL_USER_NAME,
      createdAt: new Date().toISOString()
    }
    this.db.run(`INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)`, [
      user.id,
      user.name,
      user.createdAt
    ])
    return user
  }

  async getPreferences(userId: string): Promise<UserPreferences> {
    const row = this.db.get(`SELECT * FROM preferences WHERE user_id = ?`, [userId]) as Row | null
    if (!row) return { ...DEFAULT_PREFERENCES, userId }
    const prefs = preferencesFromRow(row)
    // 兜底合并：库里存的是旧版本偏好时，新加字段用默认值补上
    return { ...DEFAULT_PREFERENCES, ...prefs, userId }
  }

  async savePreferences(prefs: UserPreferences): Promise<void> {
    this.db.run(
      `INSERT INTO preferences (user_id, data) VALUES (?, ?)
       ON CONFLICT(user_id) DO UPDATE SET data = excluded.data`,
      [prefs.userId, JSON.stringify(prefs)]
    )
  }

  /* ============================ 阅读进度 ============================ */

  async getReadingProgress(userId: string, carrierId: string): Promise<ReadingProgress | null> {
    const row = this.db.get(
      `SELECT * FROM reading_progress WHERE user_id = ? AND carrier_id = ?`,
      [userId, carrierId]
    ) as Row | null
    return row ? readingProgressFromRow(row) : null
  }

  async saveReadingProgress(progress: ReadingProgress): Promise<void> {
    this.db.run(
      `INSERT INTO reading_progress (user_id, carrier_id, position, percent, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, carrier_id) DO UPDATE SET
         position=excluded.position, percent=excluded.percent, updated_at=excluded.updated_at`,
      [progress.userId, progress.carrierId, progress.position, progress.percent, progress.updatedAt]
    )
  }

  /* ============================ 标注 ============================ */

  async listAnnotations(userId: string, carrierId: string): Promise<Annotation[]> {
    const rows = this.db.all(
      `SELECT * FROM annotations WHERE user_id = ? AND carrier_id = ? ORDER BY created_at ASC`,
      [userId, carrierId]
    ) as Row[]
    return rows.map(annotationFromRow)
  }

  async saveAnnotation(annotation: Annotation): Promise<void> {
    this.db.run(
      `INSERT INTO annotations (id, user_id, carrier_id, location, kind, text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET text=excluded.text, location=excluded.location`,
      [
        annotation.id,
        annotation.userId,
        annotation.carrierId,
        annotation.location,
        annotation.kind,
        annotation.text,
        annotation.createdAt
      ]
    )
  }

  /* ============================ 已掌握 ============================ */

  async listMastery(userId: string): Promise<MasteryRecord[]> {
    const rows = this.db.all(`SELECT * FROM mastery WHERE user_id = ?`, [userId]) as Row[]
    return rows.map(masteryFromRow)
  }

  async saveMastery(record: MasteryRecord): Promise<void> {
    this.db.run(
      `INSERT INTO mastery (user_id, node_id, mastered, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, node_id) DO UPDATE SET
         mastered=excluded.mastered, updated_at=excluded.updated_at`,
      [record.userId, record.nodeId, rowHelpers.boolToInt(record.mastered), record.updatedAt]
    )
  }

  /* ============================ 收藏 ============================ */

  async listFavorites(userId: string): Promise<Favorite[]> {
    const rows = this.db.all(
      `SELECT * FROM favorites WHERE user_id = ? ORDER BY created_at DESC`,
      [userId]
    ) as Row[]
    return rows.map(favoriteFromRow)
  }

  async saveFavorite(fav: Favorite): Promise<void> {
    this.db.run(
      `INSERT INTO favorites (user_id, carrier_id, created_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id, carrier_id) DO NOTHING`,
      [fav.userId, fav.carrierId, fav.createdAt]
    )
  }

  /* ============================ 书签 ============================ */

  async listBookmarks(userId: string, carrierId: string): Promise<Bookmark[]> {
    const rows = this.db.all(
      `SELECT * FROM bookmarks WHERE user_id = ? AND carrier_id = ? ORDER BY page_no ASC`,
      [userId, carrierId]
    ) as Row[]
    return rows.map(bookmarkFromRow)
  }

  async saveBookmark(bookmark: Bookmark): Promise<void> {
    this.db.run(
      `INSERT INTO bookmarks (id, user_id, carrier_id, page_no, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET note=excluded.note, page_no=excluded.page_no`,
      [
        bookmark.id,
        bookmark.userId,
        bookmark.carrierId,
        bookmark.pageNo,
        bookmark.note ?? null,
        bookmark.createdAt
      ]
    )
  }

  async deleteBookmark(bookmarkId: string): Promise<void> {
    this.db.run(`DELETE FROM bookmarks WHERE id = ?`, [bookmarkId])
  }

  /* ============================ 对话 ============================ */

  async listConversations(userId: string): Promise<Conversation[]> {
    const rows = this.db.all(
      `SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC`,
      [userId]
    ) as Row[]
    return rows.map(conversationFromRow)
  }

  async createConversation(conversation: Conversation): Promise<Conversation> {
    this.db.run(
      `INSERT INTO conversations (id, title, mode, user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title=excluded.title, mode=excluded.mode,
                                     updated_at=excluded.updated_at`,
      [
        conversation.id,
        conversation.title,
        conversation.mode,
        conversation.userId,
        conversation.createdAt,
        conversation.updatedAt
      ]
    )
    return conversation
  }

  async deleteConversation(conversationId: string): Promise<void> {
    // 外键 ON DELETE CASCADE 会连带删消息；仍显式删一次，防止外键被关掉的情况
    this.db.run(`DELETE FROM messages WHERE conversation_id = ?`, [conversationId])
    this.db.run(`DELETE FROM conversations WHERE id = ?`, [conversationId])
  }

  async listMessages(conversationId: string): Promise<ChatMessage[]> {
    const rows = this.db.all(
      `SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC`,
      [conversationId]
    ) as Row[]
    return rows.map(messageFromRow)
  }

  async saveMessage(message: ChatMessage): Promise<void> {
    this.db.run(
      `INSERT INTO messages (id, conversation_id, role, content, citations, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET content=excluded.content, citations=excluded.citations`,
      [
        message.id,
        message.conversationId,
        message.role,
        message.content,
        message.citations ? JSON.stringify(message.citations) : null,
        message.createdAt
      ]
    )
  }
}

/* ============================ 小工具 ============================ */
