/**
 * 扫描件 OCR（第 15 期，主进程）。
 *
 * 两条链路，共用一个"识别图片"的侧车：
 *
 * 1. **扫描版 PDF**：把没有文字层的页渲染成 PNG（pdfjs + @napi-rs/canvas），
 *    交给 OCR 侧车识别，再把识别出来的文字写回 BookDoc 的对应页。
 * 2. **图片载体**：图片本身就是一页书，直接交给 OCR 侧车，生成单页 BookDoc。
 *
 * 为什么用 Windows 内置 OCR（Windows.Media.Ocr）：
 * - 不引第三方 OCR 依赖、不下载模型、离线可用；
 * - 中文（zh-Hans-CN）识别效果对扫描书页够用；
 * - 换引擎时只换 `ocr_sidecar.ps1`，主进程不用动（与转写侧车同一套思路）。
 *
 * 三个刻意的边界：
 * - **只识别没有文字层的页**：有文字层的页直接用抽取结果，不重复识别；
 * - **识别不出文字时如实保留占位说明**，不把空白页伪装成成功；
 * - **临时 PNG 用完即删**（finally），不往用户数据目录里留垃圾。
 */

import type { BookDoc, DocPage, TocItem } from '@shared/types/book'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { OCR_PLACEHOLDER } from './pdf'

/** OCR 侧车返回的单页结构 */
interface OcrPageResult {
  image: string
  lines: string[]
  text: string
  error?: string
}

interface OcrSidecarOutput {
  pages: OcrPageResult[]
}

/** 找到 PowerShell 解释器（Windows 自带） */
function findPowershell(): string {
  const candidates = [
    'powershell.exe',
    join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  ]
  for (const c of candidates) {
    if (c === 'powershell.exe' || existsSync(c)) return c
  }
  return 'powershell.exe'
}

/** 侧车脚本路径（与转写侧车同样的查找策略） */
function sidecarPath(): string {
  // 打包成 CJS 时 import.meta.url 可能不存在（esbuild 单文件探针），
  // 这时退回当前工作目录；开发态（out/main）能正常拿到 out/main 目录。
  let here = process.cwd()
  try {
    here = dirname(fileURLToPath(import.meta.url))
  } catch {
    /* 保持 process.cwd() */
  }
  const candidates = [
    join(here, 'ocr_sidecar.ps1'),
    join(here, '..', '..', 'src', 'main', 'ingest', 'ocr_sidecar.ps1'),
    join(here, '..', 'src', 'main', 'ingest', 'ocr_sidecar.ps1'),
    join(process.cwd(), 'src', 'main', 'ingest', 'ocr_sidecar.ps1'),
    join(process.resourcesPath ?? '', 'ocr_sidecar.ps1')
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return candidates[candidates.length - 1]
}

/**
 * 识别一组图片，返回每张图的识别行。
 *
 * @param images    图片文件路径（PNG 等）
 * @param onProgress 进度回调（0~1）
 * @param language   识别语言，默认中文简体
 */
export async function ocrImages(
  images: string[],
  onProgress?: (p: number) => void,
  language = 'zh-Hans-CN'
): Promise<OcrPageResult[]> {
  if (images.length === 0) return []

  const script = sidecarPath()
  if (!existsSync(script)) {
    throw new Error(`OCR 侧车脚本找不到：${script}（请确认安装包完整）`)
  }

  const workDir = await mkdtemp(join(tmpdir(), 'ember-ocr-'))
  const manifestFile = join(workDir, 'manifest.json')
  const outFile = join(workDir, 'result.json')

  try {
    await writeFile(
      manifestFile,
      JSON.stringify({ language, images }, null, 2),
      'utf8'
    )
    await runSidecar(findPowershell(), script, manifestFile, outFile, onProgress)
    const raw = await readFile(outFile, 'utf8')
    let parsed: OcrSidecarOutput
    try {
      parsed = JSON.parse(raw) as OcrSidecarOutput
    } catch {
      throw new Error('OCR 结果不是合法 JSON（侧车输出损坏）')
    }
    return (parsed.pages ?? []).map((p) => ({
      image: String(p.image ?? ''),
      lines: (p.lines ?? []).map((l) => String(l ?? '').trim()).filter(Boolean),
      text: String(p.text ?? ''),
      error: p.error
    }))
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

/** 起 PowerShell 侧车、收进度、等退出 */
function runSidecar(
  powershell: string,
  script: string,
  manifestFile: string,
  outFile: string,
  onProgress?: (p: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      '-Manifest',
      manifestFile,
      '-Output',
      outFile
    ]

    const child = spawn(powershell, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })

    let stderr = ''
    let settled = false

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const m = /^PROGRESS\s+([0-9.]+)/.exec(line.trim())
        if (m) onProgress?.(Math.max(0, Math.min(1, Number(m[1]))))
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
      if (stderr.length > 8000) stderr = stderr.slice(-8000)
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      reject(new Error(`启动 OCR 进程失败：${err.message}`))
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (code === 0) {
        resolve()
        return
      }
      const tail = stderr.trim().split(/\r?\n/).slice(-4).join(' | ')
      reject(new Error(`OCR 失败（退出码 ${code}）：${tail || '无错误输出'}`))
    })
  })
}

/**
 * 把 Windows OCR 的行内中文空格去掉。
 * Windows OCR 对中文常返回"火 种 手 册"这种字间带空格的文本，
 * 去掉汉字之间的空格才能被检索命中。
 */
export function normalizeOcrLines(lines: string[]): string[] {
  return lines
    .map((l) => l.replace(/(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '').trim())
    .filter(Boolean)
}

/** 渲染 PDF 指定页为 PNG（返回页号 → 文件路径） */
async function renderPdfPages(
  filePath: string,
  pageNumbers: number[],
  outDir: string
): Promise<Map<number, string>> {
  const pdfjs = (await dynamicImport('pdfjs-dist/legacy/build/pdf.mjs')) as {
    getDocument: (opts: Record<string, unknown>) => {
      promise: Promise<PdfDoc>
      destroy: () => Promise<void>
    }
  }
  const canvas = loadCanvas()
  const data = new Uint8Array(await readFile(filePath))
  const task = pdfjs.getDocument({
    data,
    isEvalSupported: false,
    disableFontFace: true
  })
  const pdf = await task.promise
  const map = new Map<number, string>()
  try {
    for (const pageNo of pageNumbers) {
      const page = await pdf.getPage(pageNo)
      const viewport = page.getViewport({ scale: 2 })
      const canvasObj = canvas.createCanvas(
        Math.ceil(viewport.width),
        Math.ceil(viewport.height)
      )
      const ctx = canvasObj.getContext('2d')
      await page.render({ canvasContext: ctx, viewport, canvas: canvasObj }).promise
      const png = canvasObj.toBuffer('image/png')
      const outPath = join(outDir, `page-${pageNo}.png`)
      await writeFile(outPath, png)
      map.set(pageNo, outPath)
    }
  } finally {
    await task.destroy()
  }
  return map
}

/** 动态 import（同 pdf.ts：绕开 esbuild 把 import() 改写成 require()） */
const dynamicImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string
) => Promise<unknown>

/** 取 @napi-rs/canvas（pdfjs-dist 的 optional 依赖，在 pnpm 存储里） */
function loadCanvas(): {
  createCanvas: (w: number, h: number) => {
    getContext: (t: string) => unknown
    toBuffer: (t: string) => Uint8Array
  }
} {
  // 第 17 期：打包后 node_modules 会被拍平，@napi-rs/canvas 可能已经在顶层；
  // 先按普通依赖 require，找不到再退回 pdfjs-dist 相邻目录（pnpm 开发态布局）。
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('@napi-rs/canvas') as ReturnType<typeof loadCanvas>
  } catch {
    /* 继续尝试相邻目录 */
  }
  const pkg = require.resolve('pdfjs-dist/package.json') as string
  const canvasDir = join(dirname(pkg), '..', '@napi-rs', 'canvas')
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require(canvasDir) as ReturnType<typeof loadCanvas>
  } catch (err) {
    throw new Error(
      `渲染 PDF 页需要 @napi-rs/canvas，但没有找到：${err instanceof Error ? err.message : String(err)}`
    )
  }
}

/** 最小化的 pdf.js 文档接口 */
interface PdfDoc {
  getPage(n: number): Promise<{
    getViewport(opts: { scale: number }): { width: number; height: number }
    render(opts: Record<string, unknown>): { promise: Promise<void> }
  }>
}

/**
 * 对扫描版 PDF 做 OCR：只识别没有文字层的页，把文字写回 BookDoc。
 *
 * @param carrierId  载体 id
 * @param filePath   PDF 原文件路径
 * @param doc        现有文档（含扫描页占位）
 * @param onProgress 进度回调（0~1）
 * @returns 识别后的文档（页顺序不变）
 */
export async function ocrPdf(
  carrierId: string,
  filePath: string,
  doc: BookDoc,
  onProgress?: (p: number) => void
): Promise<BookDoc> {
  const scanned = doc.pages
    .filter((p) => p.paragraphs.some((t) => t.includes(OCR_PLACEHOLDER)))
    .map((p) => p.pageNo)
  if (scanned.length === 0) {
    onProgress?.(1)
    return doc
  }

  const workDir = await mkdtemp(join(tmpdir(), 'ember-ocr-pdf-'))
  try {
    const rendered = await renderPdfPages(filePath, scanned, workDir)
    const images = scanned.map((n) => rendered.get(n)).filter((p): p is string => Boolean(p))
    const results = await ocrImages(images, onProgress)
    const byImage = new Map(results.map((r) => [r.image, r]))

    const pages = doc.pages.map((page) => {
      const img = rendered.get(page.pageNo)
      if (!img) return page
      const r = byImage.get(img)
      const lines = normalizeOcrLines(r?.lines ?? [])
      const paragraphs = lines.length > 0 ? lines : [OCR_PLACEHOLDER]
      return { ...page, chapter: lines.length > 0 ? '文字识别' : page.chapter, paragraphs }
    })

    return { ...doc, pages, toc: buildToc(pages) }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 对图片载体做 OCR：图片本身就是一页书。
 *
 * @param carrierId 载体 id
 * @param filePath  图片原文件路径
 * @param title     标题
 * @param onProgress 进度回调（0~1）
 */
export async function ocrImageFile(
  carrierId: string,
  filePath: string,
  title: string,
  onProgress?: (p: number) => void
): Promise<BookDoc> {
  const results = await ocrImages([filePath], onProgress)
  const lines = normalizeOcrLines(results[0]?.lines ?? [])
  const page: DocPage = {
    pageNo: 1,
    chapter: '图片',
    paragraphs: lines.length > 0 ? lines : [OCR_PLACEHOLDER]
  }
  const pages = [page]
  return {
    carrierId,
    title,
    pages,
    toc: buildToc(pages)
  }
}

/** 由页生成目录：连续同章节的页合并成一条 */
function buildToc(pages: DocPage[]): TocItem[] {
  const toc: TocItem[] = []
  for (const page of pages) {
    const last = toc[toc.length - 1]
    if (last && last.title === page.chapter) {
      last.pageCount += 1
    } else {
      toc.push({ title: page.chapter, pageNo: page.pageNo, pageCount: 1 })
    }
  }
  return toc
}
