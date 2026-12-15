/**
 * PDF 引擎封装（渲染层）。
 *
 * 用 pdfjs-dist 的 legacy 构建：它在 Electron 的 file:// 页面里最稳——
 * 不依赖真正的 Web Worker（import worker 模块后走 fake worker，主线程跑），
 * 绕开了 file:// 下 new Worker 的跨源限制与 CSP 限制。
 *
 * 两个入口：
 * - loadPdfDoc(hash)：按内容哈希取对象仓里的 PDF，按哈希缓存文档代理（同一本只解析一次）。
 * - pdfPageCount(hash)：只问页数——扫描版 PDF 没有文字层时，靠它也能整页渲染。
 */

import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { objectUrl } from './objectUrl'

/** worker 模块只加载一次：导入即把 WorkerMessageHandler 挂到 globalThis.pdfjsWorker */
let workerReady: Promise<void> | null = null
function ensureWorker(): Promise<void> {
  if (!workerReady) {
    workerReady = import('pdfjs-dist/legacy/build/pdf.worker.mjs').then(() => undefined)
  }
  return workerReady
}

/** 已打开的 PDF 文档（按内容哈希缓存） */
const docs = new Map<string, Promise<PDFDocumentProxy>>()

/**
 * 打开库里的一个 PDF。
 *
 * cMapUrl / standardFontDataUrl / wasmUrl / iccUrl 都必须是「相对路径 + 尾斜杠」：
 * pdfjs 会按 `${baseUrl}${filename}` 拼地址；file:// 下 isValidFetchUrl 为 false，
 * 会自动退到 XHR 读取，相对路径能正确解析到页面同目录的 public/pdfjs/。
 */
export async function loadPdfDoc(hash: string): Promise<PDFDocumentProxy> {
  await ensureWorker()
  let p = docs.get(hash)
  if (!p) {
    p = pdfjsLib.getDocument({
      url: objectUrl(hash),
      cMapUrl: 'pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: 'pdfjs/standard_fonts/',
      wasmUrl: 'pdfjs/wasm/',
      iccUrl: 'pdfjs/iccs/'
    }).promise
    docs.set(hash, p)
    // 打开失败就别把坏结果留在缓存里，下次还能重试
    p.catch(() => docs.delete(hash))
  }
  return p
}

/** 某个 PDF 的页数 */
export async function pdfPageCount(hash: string): Promise<number> {
  const doc = await loadPdfDoc(hash)
  return doc.numPages
}
