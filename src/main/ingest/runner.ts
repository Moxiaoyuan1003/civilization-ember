/**
 * 摄取任务运行器（主进程）。
 *
 * 职责：把队列里的任务按顺序跑完，把每次进展**立刻写回数据库**。
 *
 * 三条刻意的设计：
 *
 * 1. **同一时刻只跑一个任务**。
 *    单机批处理，并行跑只会让磁盘和 CPU 互相抢，进度条也不再可信。
 *    用户看到的是"一次专心做一件事"。
 *
 * 2. **每个阶段结束就落库**，不是全部跑完才写。
 *    这样应用被强杀，重开也能看到"解析完了、卡在索引"，
 *    而不是显示成什么都没发生。断点续传靠的就是这个 checkpoint。
 *
 * 3. **没实现的阶段如实标 skippedStages，不假装成功**。
 *    第 9 期能真做的是：入库存原文件、纯文本/网页正文解析与建索引。
 *    PDF/EPUB 解析（第 10 期）、转写（第 13 期）、OCR（第 15 期）都还没实现，
 *    任务会明确写"这些阶段跳过了，等第几期"。
 *    假装完成会让用户以为"书能读了"，点进去却是空白——那比诚实标注糟得多。
 */

import type { Database } from 'node-sqlite3-wasm'
import type { IngestStage, IngestTask } from '@shared/types/ingest'
import { IngestRepo, nextStageOf, stagesForType } from '../storage/ingestRepo'
import { DocumentRepo } from '../storage/documents'
import { objectFilePath } from '../storage/objects'
import { indexCarrier } from '../storage/searchIndex'
import { transcribeFile, saveTranscript, type TranscribeOptions } from './transcribe'
import { getCurrentSettings } from '../settings/service'
import { paginateText } from './paginate'
import { extractPdf } from './pdf'
import { extractEpub } from './epub'
import { OCR_PLACEHOLDER } from './pdf'
import { ocrPdf, ocrImageFile } from './ocr'
import { suggestNodesForCarrier } from './treeing'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'

/** 各阶段是否已实现（能力边界就写在这张表里） */
const STAGE_IMPLEMENTED: Record<IngestStage, boolean> = {
  queued: true,
  parsing: true, // 第 10 期：TXT/MD/PDF/EPUB/网页全支持
  ocr: true, // 第 15 期：扫描版 PDF 页 + 图片载体
  transcribing: true, // 第 13 期：faster-whisper 侧车
  indexing: true, // 正文驱动的关键词索引（第 12 期升级为倒排 + BM25）
  treeing: true, // 第 16 期：只做"AI/启发式建议、人确认"，不自动改树
  done: true,
  failed: true
}

/**
 * 转写参数（第 14 期起从整机设置读取；设置页改什么就用什么）。
 * 读不到设置时退回 CPU + small + 自动语言（与本机实际能力一致）。
 */
function transcribeOptionsFromSettings(): TranscribeOptions {
  try {
    const t = getCurrentSettings().transcription
    return {
      modelSize: t.modelSize,
      device: t.device,
      language: t.language
    }
  } catch {
    return { modelSize: 'small', device: 'cpu', language: 'auto' }
  }
}

/** 模拟每一步的耗时（真实解析很快，但让界面进度条有过程感） */
const STEP_DELAY_MS = 220

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export class IngestRunner {
  private readonly repo: IngestRepo
  private readonly docs: DocumentRepo
  /** 当前在跑的任务 id（null = 空闲） */
  private runningId: string | null = null
  /** 是否有挂起的"该继续跑队列"请求 */
  private draining = false

  constructor(private readonly db: Database) {
    this.repo = new IngestRepo(db)
    this.docs = new DocumentRepo(db)
  }

  /** 新建一条任务并塞进队列（不立刻执行） */
  enqueue(carrierId: string, carrierTitle: string, carrierType: IngestTask['carrierType']): IngestTask {
    const now = new Date().toISOString()
    const task: IngestTask = {
      id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      carrierId,
      carrierTitle,
      carrierType,
      status: 'pending',
      stage: 'queued',
      progress: 0,
      checkpoint: [],
      skippedStages: [],
      resumable: true,
      attempts: 0,
      maxAttempts: 3,
      createdAt: now,
      updatedAt: now
    }
    this.repo.save(task)
    // 入队后尝试启动（异步，不阻塞调用方）
    void this.drain()
    return task
  }

  /** 空闲就取出最早一条 pending 任务开跑 */
  private async drain(): Promise<void> {
    if (this.draining || this.runningId) return
    this.draining = true
    try {
      // 找到最早一条待处理的
      const pending = this.repo
        .list()
        .filter((t) => t.status === 'pending')
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]
      if (!pending) return
      this.draining = false
      await this.runTask(pending.id)
    } finally {
      this.draining = false
    }
  }

  /** 跑完指定任务的全部阶段 */
  private async runTask(id: string): Promise<void> {
    const task = this.repo.get(id)
    if (!task) return

    this.runningId = id
    this.patch(id, { status: 'running', lastError: undefined })

    try {
      const pipeline = stagesForType(task.carrierType)
      for (const stage of pipeline) {
        // 每次循环都重读最新状态：用户可能刚点了暂停
        const current = this.repo.get(id)
        if (!current) return // 被取消了
        if (current.status === 'paused') return // 暂停：留着 checkpoint，下次续
        if (current.checkpoint.includes(stage)) continue // 断点续传：跳过已完成

        // 该阶段还没实现 → 记进 skippedStages，继续下一个
        if (!STAGE_IMPLEMENTED[stage]) {
          const skipped = [...new Set([...current.skippedStages, stage])]
          this.patch(id, {
            stage,
            skippedStages: skipped,
            note: `${SKIP_NOTE[stage] ?? '该阶段尚未实现'}（任务本身已完成入库）`
          })
          await delay(STEP_DELAY_MS)
          continue
        }

        this.patch(id, { stage, progress: stageProgress(pipeline, stage, 0) })
        await this.executeStage(id, stage, current)
      }

      // 全部阶段走完
      const finalTask = this.repo.get(id)
      if (!finalTask) return
      if (finalTask.status === 'paused') return
      const note =
        finalTask.skippedStages.length > 0
          ? `已入库；${finalTask.skippedStages.map((s) => SKIP_NOTE[s] ?? s).join('、')}`
          : undefined
      this.patch(id, { status: 'done', stage: 'done', progress: 1, note })
      // 任务完成 → 载体的状态也要跟着改。
      // 不改就会一直显示"待摄取"，首页统计和图书馆列表都在说假话：
      // 明明已经入库解析完了，用户看到的还是"还没处理"。
      this.setCarrierStatus(finalTask.carrierId, 'ready')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const cur = this.repo.get(id)
      this.patch(id, {
        status: cur && cur.attempts < cur.maxAttempts ? 'failed' : 'failed',
        stage: 'failed',
        lastError: msg
      })
      // 解析失败也要如实反映到载体上：原件在库里，但内容读不出来，
      // 标 failed 而不是 ready，否则用户点开是空白会以为软件坏了。
      if (cur) this.setCarrierStatus(cur.carrierId, 'failed')
      console.error(`[ingest] 任务 ${id} 失败：`, msg)
    } finally {
      this.runningId = null
      // 队列里还有就接着跑
      void this.drain()
    }
  }

  /** 执行单个阶段 */
  private async executeStage(id: string, stage: IngestStage, task: IngestTask): Promise<void> {
    switch (stage) {
      case 'parsing': {
        await this.doParse(task, (p) => this.patch(id, { progress: stageProgress(stagesForType(task.carrierType), stage, p) }))
        break
      }
      case 'transcribing': {
        // 第 13 期：音视频 → 带时间戳的转写文本（faster-whisper 侧车）。
        // 进度由侧车 stdout 的 PROGRESS 行驱动，直接折算到整个流水线的进度上。
        await this.doTranscribe(task, (p) =>
          this.patch(id, { progress: stageProgress(stagesForType(task.carrierType), stage, p) })
        )
        break
      }
      case 'ocr': {
        // 第 15 期：扫描版 PDF 页 / 图片载体 → 文字识别（Windows 内置 OCR 侧车）。
        await this.doOcr(task, (p) =>
          this.patch(id, { progress: stageProgress(stagesForType(task.carrierType), stage, p) })
        )
        break
      }
      case 'indexing': {
        // 第 12 期：建立全文倒排索引（中文 bigram + BM25）。
        // 先清掉该载体的旧索引再重建，保证重复摄取/重新解析后结果一致。
        await delay(STEP_DELAY_MS)
        try {
          indexCarrier(this.db, task.carrierId)
        } catch (err) {
          // 索引失败不阻断入库（载体本身已经能看），但如实记进 note
          const msg = err instanceof Error ? err.message : String(err)
          const cur = this.repo.get(id)
          if (cur) {
            const skipped: IngestStage[] = [...new Set<IngestStage>([...cur.skippedStages, 'indexing'])]
            this.patch(id, { skippedStages: skipped, note: `全文索引建立失败：${msg}` })
          }
        }
        break
      }
      case 'treeing': {
        // 第 16 期：生成"这个载体能支撑哪个技术节点"的建议，写进 tree_suggestions。
        // 只建议不落树——等用户在技术树页的"入树建议"面板里采纳才真正写节点/边。
        await this.doTreeing(task, (p) =>
          this.patch(id, { progress: stageProgress(stagesForType(task.carrierType), stage, p) })
        )
        break
      }
      default:
        await delay(STEP_DELAY_MS)
        break
    }

    // 阶段完成 → 记进 checkpoint
    const cur = this.repo.get(id)
    if (!cur) return
    this.patch(id, {
      checkpoint: [...new Set([...cur.checkpoint, stage])],
      progress: stageProgress(stagesForType(cur.carrierType), stage, 1)
    })
  }

  /**
   * 真解析：把载体对应的原文件读出来切页。
   *
   * 第 10 期已支持：
   * - 纯文本 / Markdown → 按字数装箱
   * - PDF → 逐页抽文字（扫描版如实报需要 OCR）
   * - EPUB → 按 spine 顺序逐章抽正文
   * - 网页 → 抓取时已解析，这里只确认
   *
   * 尚未支持的格式（音视频转写、图片 OCR）会明确抛错，
   * 让任务标失败而不是静默假成功——用户点开书看到空白，
   * 比看到"解析失败：这个格式还没接入"更糟。
   */
  private async doParse(task: IngestTask, onProgress: (p: number) => void): Promise<void> {
    const row = this.db.get(`SELECT * FROM carriers WHERE id = ?`, [task.carrierId]) as
      | Record<string, string | number | null>
      | null
    if (!row) throw new Error('载体不存在')

    const format = String(row.format ?? '').toLowerCase()
    const objectHash = row.object_hash === null ? null : String(row.object_hash)

    // 网页：正文在抓取时就已解析并写进 documents，这里只确认
    if (task.carrierType === 'webpage') {
      onProgress(1)
      return
    }

    if (!objectHash) throw new Error('这个载体没有原文件（演示数据），无法解析')
    const filePath = objectFilePath(objectHash)
    if (!filePath || !existsSync(filePath)) throw new Error('原文件在对象仓里找不到了')

    /* ---- 纯文本类 ---- */
    const isText = format === 'txt' || format === 'md' || format === 'markdown' || format === 'text'
    if (isText) {
      onProgress(0.3)
      const raw = await readFile(filePath, 'utf8')
      onProgress(0.6)
      const doc = paginateText(task.carrierId, raw, task.carrierTitle)
      this.docs.save(doc)
      this.noteParsed(task.carrierId, doc.pages.length, 0)
      onProgress(1)
      return
    }

    /* ---- PDF ---- */
    if (format === 'pdf') {
      const result = await extractPdf(task.carrierId, filePath, task.carrierTitle, (r) =>
        onProgress(0.1 + r * 0.85)
      )
      if (!result.doc) {
        // 整本都是扫描页：先存一份占位文档，交给后面的 ocr 阶段识别。
        // 不在这里抛错——否则整本扫描件根本走不到 ocr 阶段。
        const pages = Array.from({ length: result.totalPages }, (_, i) => ({
          pageNo: i + 1,
          chapter: '正文',
          paragraphs: [OCR_PLACEHOLDER]
        }))
        this.docs.save({
          carrierId: task.carrierId,
          title: task.carrierTitle,
          pages,
          toc: [{ title: '正文', pageNo: 1, pageCount: result.totalPages }]
        })
        this.noteParsed(task.carrierId, result.totalPages, result.scannedPages)
        onProgress(1)
        return
      }
      this.docs.save(result.doc)
      this.noteParsed(task.carrierId, result.doc.pages.length, result.scannedPages)
      onProgress(1)
      return
    }

    /* ---- EPUB ---- */
    if (format === 'epub') {
      const result = await extractEpub(task.carrierId, filePath, task.carrierTitle, (r) =>
        onProgress(0.1 + r * 0.85)
      )
      if (!result.doc) {
        throw new Error(result.reason ?? '这本 EPUB 里没有可读的文字')
      }
      this.docs.save(result.doc)
      this.noteParsed(task.carrierId, result.doc.pages.length, 0)
      onProgress(1)
      return
    }

    /* ---- 音视频：解析阶段只确认原文件在，转写交给 transcribing 阶段 ---- */
    // 为什么 parsing 不直接转写：流水线里 transcribing 是独立阶段，
    // 分开才能"解析成功、转写失败"时断点续传，也才能在界面上看到卡在哪一步。
    if (task.carrierType === 'video' || task.carrierType === 'audio') {
      onProgress(1)
      return
    }

    /* ---- 还没接入的格式，如实报错 ---- */
    throw new Error(`暂不支持解析 ${format || '该'} 格式（原文件已安全入库存好，不会丢）`)
  }

  /**
   * 真转写：把音视频原文件交给 Python 侧车（faster-whisper），
   * 结果写进 transcripts 表，供播放器做字幕/时间轴、供索引按句检索。
   *
   * 边界：
   * - 原文件不在对象仓 → 直接抛错（不假装成功）；
   * - 转写失败（没装 Python/模型下载失败）→ 抛出，任务标 failed 并如实写原因；
   * - 转写成功但没识别出任何句子 → 仍写入空转写，但 note 里说明，避免用户以为有内容。
   */
  private async doTranscribe(task: IngestTask, onProgress: (p: number) => void): Promise<void> {
    const row = this.db.get(`SELECT * FROM carriers WHERE id = ?`, [task.carrierId]) as
      | Record<string, string | number | null>
      | null
    if (!row) throw new Error('载体不存在')

    const objectHash = row.object_hash === null ? null : String(row.object_hash)
    if (!objectHash) throw new Error('这个载体没有原文件（演示数据），无法转写')
    const filePath = objectFilePath(objectHash)
    if (!filePath || !existsSync(filePath)) throw new Error('原文件在对象仓里找不到了')

    onProgress(0.02)
    const transcript = await transcribeFile(filePath, transcribeOptionsFromSettings(), (p) =>
      onProgress(0.02 + p * 0.96)
    )
    transcript.carrierId = task.carrierId
    saveTranscript(this.db, transcript)
    onProgress(1)

    // 转写规模写进 description，图书馆列表能直接看出"有字幕、多少句"
    try {
      const note =
        transcript.segments.length > 0
          ? `已转写 ${transcript.segments.length} 句${transcript.language ? `（${transcript.language}）` : ''}`
          : '转写完成，但没识别出有效语句（可能是纯音乐/静音）'
      this.db.run(`UPDATE carriers SET description = ? WHERE id = ?`, [note, task.carrierId])
    } catch (err) {
      console.error('[ingest] 写转写说明失败：', err)
    }
  }

  /**
   * 真 OCR（第 15 期）：
   * - 扫描版 PDF：只识别没有文字层的页，写回 documents；
   * - 图片载体：图片本身就是一页书，识别后生成单页文档。
   *
   * 边界：识别不出文字时保留占位说明（不假装成功），note 里如实写。
   */
  private async doOcr(task: IngestTask, onProgress: (p: number) => void): Promise<void> {
    const row = this.db.get(`SELECT * FROM carriers WHERE id = ?`, [task.carrierId]) as
      | Record<string, string | number | null>
      | null
    if (!row) throw new Error('载体不存在')

    const format = String(row.format ?? '').toLowerCase()
    const objectHash = row.object_hash === null ? null : String(row.object_hash)
    if (!objectHash) throw new Error('这个载体没有原文件（演示数据），无法文字识别')
    const filePath = objectFilePath(objectHash)
    if (!filePath || !existsSync(filePath)) throw new Error('原文件在对象仓里找不到了')

    const isImage = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(format)
    if (isImage) {
      const doc = await ocrImageFile(task.carrierId, filePath, task.carrierTitle, (p) =>
        onProgress(0.02 + p * 0.96)
      )
      this.docs.save(doc)
      onProgress(1)
      this.noteOcr(task.carrierId, doc.pages.length)
      return
    }

    if (format === 'pdf') {
      const existing = this.docs.get(task.carrierId)
      if (!existing) throw new Error('PDF 还没有解析出文档，无法文字识别')
      const doc = await ocrPdf(task.carrierId, filePath, existing, (p) =>
        onProgress(0.02 + p * 0.96)
      )
      this.docs.save(doc)
      onProgress(1)
      this.noteOcr(task.carrierId, doc.pages.length)
      return
    }

    // 其它格式没有需要 OCR 的内容：阶段直接通过，不假装做了识别
    onProgress(1)
  }

  /** OCR 完成后把规模写进 carriers.description */
  private noteOcr(carrierId: string, pageCount: number): void {
    try {
      this.db.run(`UPDATE carriers SET description = ? WHERE id = ?`, [
        `已文字识别 ${pageCount} 页`,
        carrierId
      ])
    } catch (err) {
      console.error('[ingest] 写文字识别说明失败：', err)
    }
  }

  /**
   * 第 16 期：入树建议生成。
   *
   * AI 优先（配了真模型时让模型读载体摘要/节选 + 现有节点清单给建议），
   * 没配 Key / 调用失败 / 输出解析不出来时回退确定性启发式。
   * 任何失败都不该让摄取任务失败——所以整体 try/catch，只记 note。
   */
  private async doTreeing(task: IngestTask, onProgress: (p: number) => void): Promise<void> {
    onProgress(0.1)
    try {
      const created = await suggestNodesForCarrier(this.db, task.carrierId)
      onProgress(1)
      if (created.length > 0) {
        const cur = this.repo.get(task.id)
        if (cur) {
          this.patch(task.id, {
            note: `已生成 ${created.length} 条入树建议，待你在技术树页确认`
          })
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error('[ingest] 入树建议生成失败：', err)
      const cur = this.repo.get(task.id)
      if (cur) {
        const skipped: IngestStage[] = [...new Set<IngestStage>([...cur.skippedStages, 'treeing'])]
        this.patch(task.id, { skippedStages: skipped, note: `入树建议生成失败：${msg}` })
      }
      onProgress(1)
    }
  }

  /** 把解析结果的规模写进 carriers.description，图书馆列表能直接看出来 */
  private noteParsed(carrierId: string, pageCount: number, scannedPages: number): void {
    try {
      const note =
        scannedPages > 0
          ? `已解析 ${pageCount} 页（其中 ${scannedPages} 页是扫描图，待文字识别）`
          : `已解析 ${pageCount} 页`
      this.db.run(`UPDATE carriers SET description = ? WHERE id = ?`, [note, carrierId])
    } catch (err) {
      // 写说明失败不该让解析本身判失败：正文已经在 documents 表里了
      console.error('[ingest] 写解析说明失败：', err)
    }
  }

  /** 更新任务字段（自动刷 updatedAt） */
  private patch(id: string, fields: Partial<IngestTask>): void {
    const cur = this.repo.get(id)
    if (!cur) return
    this.repo.save({ ...cur, ...fields, updatedAt: new Date().toISOString() })
  }

  /**
   * 同步载体的摄取状态。
   *
   * 任务表和载体表是两张表、两个视角：任务表讲"这次处理跑到哪了"，
   * 载体表讲"这个载体整体能不能用"。首页统计、图书馆列表筛的都是载体表的 status，
   * 只改任务表不改载体表，界面就会自相矛盾。
   */
  private setCarrierStatus(carrierId: string, status: 'ready' | 'failed'): void {
    try {
      this.db.run(
        `UPDATE carriers SET status = ?, ingested_at = ? WHERE id = ?`,
        [status, status === 'ready' ? new Date().toISOString() : null, carrierId]
      )
    } catch (err) {
      // 状态同步失败不该让任务本身判失败：内容已经存好了，下次刷新还能修正
      console.error('[ingest] 同步载体状态失败：', err)
    }
  }

  /* ------------------------- 用户操作 ------------------------- */

  pause(id: string): void {
    this.patch(id, { status: 'paused' })
  }

  resume(id: string): void {
    const task = this.repo.get(id)
    if (!task) return
    // 续跑：状态回 pending，让 drain 接着执行（checkpoint 会跳过已完成阶段）
    this.patch(id, { status: 'pending', stage: nextStageOf(task) ?? 'queued', lastError: undefined })
    void this.drain()
  }

  retry(id: string): void {
    const task = this.repo.get(id)
    if (!task) return
    this.patch(id, {
      status: 'pending',
      stage: nextStageOf(task) ?? 'queued',
      attempts: task.attempts + 1,
      lastError: undefined
    })
    void this.drain()
  }

  cancel(id: string): void {
    // 正在跑的任务：先标取消（runTask 每阶段会重读状态），再删记录
    const task = this.repo.get(id)
    if (!task) return
    if (this.runningId === id) {
      this.patch(id, { status: 'paused' })
    }
    this.repo.remove(id)
  }

  /** 应用启动时调用：把上次没跑完的 running 任务改成 paused（等用户手动继续） */
  recoverAfterRestart(): void {
    for (const task of this.repo.list()) {
      if (task.status === 'running') {
        this.patch(task.id, {
          status: 'paused',
          note: '上次应用关闭时任务在运行，已暂停。点「继续」可从断点接着跑。'
        })
      }
    }
  }
}

/** 未实现阶段的说明文案（管理页直接显示） */
const SKIP_NOTE: Record<IngestStage, string> = {
  queued: '排队中',
  parsing: '解析',
  ocr: '文字识别',
  transcribing: '音视频转写',
  indexing: '建立索引',
  treeing: '入树建议（只建议、人确认）',
  done: '完成',
  failed: '失败'
}

/** 某阶段在流水线里的整体进度（stage 起点 + 该阶段内部进度 × 阶段占比） */
function stageProgress(pipeline: IngestStage[], stage: IngestStage, inner: number): number {
  const idx = pipeline.indexOf(stage)
  if (idx < 0) return 0
  return Math.min(0.99, (idx + inner) / pipeline.length)
}
