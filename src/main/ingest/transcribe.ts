/**
 * 音视频转写（第 13 期，主进程）。
 *
 * 结构分三层，各管一件事：
 *
 * 1. **跑侧车**：spawn 一个 Python 进程（`whisper_sidecar.py`）做识别。
 *    为什么放 Python：faster-whisper / FunASR / SenseVoice 全是 Python 生态，
 *    在 Node 里重写等于把"引擎可插拔"做反了；换引擎时只换脚本，主进程不动。
 *
 * 2. **收结果**：侧车把 `{language, segments, text}` 写到临时 JSON，主进程读回来。
 *    进度从 stdout 的 `PROGRESS <0~1>` 行解析，转成 onProgress 回调。
 *
 * 3. **落库**：写进 `transcripts` 表（carrier_id 主键，segments 整体存 JSON）。
 *    写完由 runner 触发 indexing 阶段，`searchIndex` 会把每句按 mm:ss 建倒排。
 *
 * 三个刻意的边界：
 * - **找不到 Python / 没装 faster-whisper 就如实报错**，不假装转写成功——
 *   用户看到空字幕比看到"转写失败：没装 faster-whisper"更糟。
 * - **CUDA 不可用自动退回 CPU**（在侧车里做）：设置里选了显卡但机器没配好，
 *   不该整条任务直接失败。
 * - **临时文件一定清掉**（finally），不往用户数据目录里留垃圾。
 */

import type { Database } from 'node-sqlite3-wasm'
import type { Transcript, TranscriptSegment } from '@shared/types/carrier'
import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

/** 转写参数（来自设置页的 TranscriptionSettings，由调用方传入） */
export interface TranscribeOptions {
  /** 模型规格：tiny/base/small/medium/large */
  modelSize: 'tiny' | 'base' | 'small' | 'medium' | 'large'
  /** 算力设备 */
  device: 'cuda' | 'cpu'
  /** 识别语言：auto / zh / en */
  language: 'auto' | 'zh' | 'en'
}

/** 侧车输出的 JSON 结构 */
interface SidecarResult {
  language?: string
  segments: { start: number; end: number; text: string }[]
  text?: string
}

/**
 * 找到本机的 Python 解释器。
 *
 * 优先级：环境变量 EMBER_PYTHON > 常见的安装路径 > PATH 里的 python。
 * 为什么显式找而不直接 `python`：Windows 上 `python` 经常指向 Microsoft Store
 * 的占位符，跑起来会弹商店而不是报错，用户完全看不懂。
 */
function findPython(): string {
  const envPython = process.env['EMBER_PYTHON']
  if (envPython && existsSync(envPython)) return envPython

  const candidates = [
    join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'Python', 'Python311', 'python.exe'),
    join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'Python', 'Python312', 'python.exe'),
    join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'Python', 'Python310', 'python.exe'),
    'C:\\Python311\\python.exe',
    'C:\\Python312\\python.exe'
  ]
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  // 退回 PATH 里的 python：由侧车启动失败时的错误信息兜底
  return process.platform === 'win32' ? 'python' : 'python3'
}

/** 侧车脚本路径：开发态在 src/main/ingest/，打包后在 out/main/ 同级 */
function sidecarPath(): string {
  // 注意：本文件编译后位于 out/main/ingest/transcribe.js，
  // 侧车脚本随源码放在 src/main/ingest/whisper_sidecar.py。
  // 构建时 electron-vite 不会复制 .py，所以从工程根目录找。
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(here, 'whisper_sidecar.py'), // 同目录（打包后若复制了）
    join(here, '..', '..', 'src', 'main', 'ingest', 'whisper_sidecar.py'), // 开发态（out/main → 工程根）
    join(process.cwd(), 'src', 'main', 'ingest', 'whisper_sidecar.py'),
    join(process.resourcesPath ?? '', 'whisper_sidecar.py') // 打包后放 resources
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return candidates[candidates.length - 1]
}

/**
 * 转写一个媒体文件，返回带时间戳的分段。
 *
 * @param inputPath 媒体文件路径（对象仓里的原文件）
 * @param options   转写参数
 * @param onProgress 进度回调（0~1）
 * @throws 侧车退出码非 0 时抛出带 stderr 的错误
 */
export async function transcribeFile(
  inputPath: string,
  options: TranscribeOptions,
  onProgress?: (p: number) => void
): Promise<Transcript> {
  const python = findPython()
  const script = sidecarPath()
  if (!existsSync(script)) {
    throw new Error(`转写侧车脚本找不到：${script}（请确认安装包完整）`)
  }

  const workDir = await mkdtemp(join(tmpdir(), 'ember-whisper-'))
  const outFile = join(workDir, 'result.json')

  try {
    await runSidecar(python, script, inputPath, outFile, options, onProgress)

    const raw = await readFile(outFile, 'utf8')
    let parsed: SidecarResult
    try {
      parsed = JSON.parse(raw) as SidecarResult
    } catch {
      throw new Error('转写结果不是合法 JSON（侧车输出损坏）')
    }

    const segments: TranscriptSegment[] = (parsed.segments ?? []).map((s) => ({
      startSec: Number(s.start) || 0,
      endSec: Number(s.end) || 0,
      text: String(s.text ?? '').trim()
    }))

    const rawText = parsed.text?.trim() || segments.map((s) => s.text).join('\n')

    return {
      carrierId: '', // 由调用方填（transcribeFile 不知道载体 id）
      language: parsed.language || undefined,
      segments,
      rawText
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

/** 起侧车进程、收进度、等退出 */
function runSidecar(
  python: string,
  script: string,
  inputPath: string,
  outFile: string,
  options: TranscribeOptions,
  onProgress?: (p: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      script,
      '--input',
      inputPath,
      '--output',
      outFile,
      '--model',
      options.modelSize,
      '--device',
      options.device,
      '--language',
      options.language
    ]

    const child = spawn(python, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })

    let stderr = ''
    let settled = false

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      // 侧车把进度写成 `PROGRESS 0.1234` 行，其余内容忽略
      for (const line of chunk.split(/\r?\n/)) {
        const m = /^PROGRESS\s+([0-9.]+)/.exec(line.trim())
        if (m) onProgress?.(Math.max(0, Math.min(1, Number(m[1]))))
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
      // 只留最后几行，避免把整段下载日志塞进错误信息
      if (stderr.length > 8000) stderr = stderr.slice(-8000)
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      reject(new Error(`启动转写进程失败：${err.message}`))
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (code === 0) {
        resolve()
        return
      }
      const tail = stderr.trim().split(/\r?\n/).slice(-4).join(' | ')
      reject(new Error(`转写失败（退出码 ${code}）：${tail || '无错误输出'}`))
    })
  })
}

/**
 * 把转写结果写进 transcripts 表（存在则覆盖）。
 *
 * 为什么单独一个函数而不是塞进 StorageService：
 * transcripts 属于"解析产物"（和 documents 一样），是 DocumentService 那条契约的事，
 * 不该混进"用户数据"的 27 个方法里。
 */
export function saveTranscript(db: Database, transcript: Transcript): void {
  db.run(
    `INSERT INTO transcripts (carrier_id, language, segments, raw_text)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(carrier_id) DO UPDATE SET
       language = excluded.language,
       segments = excluded.segments,
       raw_text = excluded.raw_text`,
    [
      transcript.carrierId,
      transcript.language ?? null,
      JSON.stringify(transcript.segments),
      transcript.rawText
    ]
  )
}
