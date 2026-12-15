<script setup lang="ts">
/**
 * PDF 单页渲染（PdfPageView）。
 *
 * 第 11 期：阅读器接真内容——PDF 逐页渲染保版式。
 * 一页 = 一张 canvas（画页面）+ 一层透明文字（TextLayer，用来选中/划线/写笔记）。
 *
 * 几个关键点（踩过的坑都写在这）：
 * - pdfjs 的 TextLayer 用 CSS 变量算尺寸，容器上必须给 --scale-factor /
 *   --total-scale-factor / --scale-round-x/y，否则文字层会缩成一条线。
 * - canvas 要按 devicePixelRatio 放大再 CSS 缩回去，否则高分屏上发虚。
 * - 页面渲染是异步的，翻页快时旧任务必须 cancel，不然新旧两页会叠在一起。
 */

import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs'
import { loadPdfDoc } from '@/lib/pdf'

const props = defineProps<{
  /** 对象仓里的 PDF 哈希 */
  hash: string
  /** 页码（从 1 开始） */
  pageNo: number
}>()

/** 页面容器（用来量宽度、放 canvas 与文字层） */
const root = ref<HTMLElement | null>(null)
/** 页面画布 */
const canvas = ref<HTMLCanvasElement | null>(null)
/** 透明文字层 */
const textDiv = ref<HTMLDivElement | null>(null)

/** 渲染失败时的说明 */
const error = ref<string | null>(null)
/** 是否还在画 */
const rendering = ref(true)

/** 当前页的渲染任务（取消用） */
let renderTask: { cancel: () => void } | null = null
/** 当前页的文字层任务 */
let textLayerTask: { cancel: () => void } | null = null
/** 组件是否已卸载（异步回调里判断，避免往已卸载的 DOM 上画） */
let disposed = false

/** 一页的原始宽度（PDF 点单位），用来按容器宽度算缩放 */
let baseWidth = 0

/** 把画布重画一遍（首次进入、翻页、容器变宽都会走这里） */
async function draw(): Promise<void> {
  if (disposed) return
  const el = root.value
  const cv = canvas.value
  const layer = textDiv.value
  if (!el || !cv || !layer) return

  // 翻页时先取消上一页还没画完的任务
  renderTask?.cancel()
  renderTask = null
  textLayerTask?.cancel()
  textLayerTask = null

  rendering.value = true
  error.value = null

  try {
    const doc = await loadPdfDoc(props.hash)
    if (disposed) return
    const page = await doc.getPage(props.pageNo)
    if (disposed) return

    // 按容器可用宽度算缩放（留一点边距），并夹在合理范围内
    const avail = Math.max(320, el.clientWidth - 48)
    if (!baseWidth) {
      const vp1 = page.getViewport({ scale: 1 })
      baseWidth = vp1.width
    }
    const scale = avail / baseWidth

    const viewport = page.getViewport({ scale })
    const dpr = window.devicePixelRatio || 1

    // 画布：物理像素放大，CSS 尺寸保持逻辑像素
    cv.width = Math.floor(viewport.width * dpr)
    cv.height = Math.floor(viewport.height * dpr)
    cv.style.width = `${Math.floor(viewport.width)}px`
    cv.style.height = `${Math.floor(viewport.height)}px`

    const ctx = cv.getContext('2d')
    if (!ctx) throw new Error('无法创建画布上下文')

    // 文字层的尺寸靠这几个 CSS 变量算
    layer.style.setProperty('--scale-factor', String(scale))
    layer.style.setProperty('--user-unit', '1')
    layer.style.setProperty('--total-scale-factor', `calc(var(--scale-factor) * var(--user-unit))`)
    layer.style.setProperty('--scale-round-x', '1px')
    layer.style.setProperty('--scale-round-y', '1px')

    renderTask = page.render({
      canvasContext: ctx,
      canvas: cv,
      viewport,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined
    }) as unknown as { cancel: () => void }
    await (renderTask as unknown as { promise: Promise<void> }).promise
    if (disposed) return

    // 文字层：给选中、划线、笔记用
    layer.replaceChildren()
    const tl = new pdfjsLib.TextLayer({
      textContentSource: page.streamTextContent(),
      container: layer,
      viewport
    })
    textLayerTask = tl as unknown as { cancel: () => void }
    await tl.render()
    if (disposed) return
    textLayerTask = null
    renderTask = null
  } catch (e) {
    // 取消是正常流程（翻页太快），不要当错误
    if (e instanceof Error && e.name === 'RenderingCancelledException') return
    if (disposed) return
    error.value = e instanceof Error ? e.message : 'PDF 页面渲染失败'
  } finally {
    if (!disposed) rendering.value = false
  }
}

/** 容器宽度变了要重画（保持页面宽度跟容器一致） */
let resizeTimer: ReturnType<typeof setTimeout> | null = null
function onResize(): void {
  if (resizeTimer) clearTimeout(resizeTimer)
  resizeTimer = setTimeout(() => void draw(), 160)
}

let ro: ResizeObserver | null = null

onMounted(() => {
  void draw()
  if (root.value) {
    ro = new ResizeObserver(onResize)
    ro.observe(root.value)
  }
})

onBeforeUnmount(() => {
  disposed = true
  if (resizeTimer) clearTimeout(resizeTimer)
  ro?.disconnect()
  ro = null
  renderTask?.cancel()
  textLayerTask?.cancel()
  renderTask = null
  textLayerTask = null
})

// 翻页 / 换书 → 重画
watch(
  () => [props.hash, props.pageNo],
  () => {
    baseWidth = 0
    void draw()
  }
)
</script>

<template>
  <div ref="root" class="pdfpage">
    <div class="pdfpage__sheet">
      <canvas ref="canvas" class="pdfpage__canvas" />
      <div ref="textDiv" class="textLayer" />
      <div v-if="rendering" class="pdfpage__mask">正在排版…</div>
      <div v-if="error" class="pdfpage__error">{{ error }}</div>
    </div>
  </div>
</template>

<style scoped>
.pdfpage {
  display: flex;
  justify-content: center;
  padding: 20px 0;
}

.pdfpage__sheet {
  position: relative;
  background: #fff;
  box-shadow: 0 2px 14px rgba(0, 0, 0, 0.18);
  /* 白纸在深色主题下也要能看清，保持纸白 */
  border-radius: 2px;
  line-height: 0;
}

.pdfpage__canvas {
  display: block;
}

.pdfpage__mask {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(255, 255, 255, 0.72);
  color: #555;
  font-size: 12.5px;
}

.pdfpage__error {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(255, 255, 255, 0.92);
  color: #b00;
  font-size: 12.5px;
  text-align: center;
}

/*
 * 文字层样式：与 pdfjs-dist/web/pdf_viewer.css 的 .textLayer 保持一致。
 * 这层文字是透明的（color: transparent），只用来让鼠标能选中——
 * 真正看到的字是 canvas 画出来的。
 */
.textLayer {
  color-scheme: only light;
  position: absolute;
  text-align: initial;
  inset: 0;
  overflow: clip;
  opacity: 1;
  line-height: 1;
  letter-spacing: normal;
  word-spacing: normal;
  text-size-adjust: none;
  forced-color-adjust: none;
  transform-origin: 0 0;
  caret-color: CanvasText;
  z-index: 0;
  --min-font-size: 1;
  --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
  --min-font-size-inv: calc(1 / var(--min-font-size));
}

.textLayer :deep(:is(span, br)) {
  color: transparent;
  position: absolute;
  white-space: pre;
  cursor: text;
  transform-origin: 0% 0%;
  user-select: text;
}

.textLayer :deep(> :not(.markedContent)),
.textLayer :deep(.markedContent span:not(.markedContent)) {
  z-index: 1;
  --font-height: 0;
  font-size: calc(var(--text-scale-factor) * var(--font-height));
  --scale-x: 1;
  --rotate: 0deg;
  transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
}

.textLayer :deep(.markedContent) {
  display: contents;
}

.textLayer :deep(span[role='img']) {
  user-select: none;
  cursor: default;
}

.textLayer :deep(::selection) {
  background: rgba(0, 0, 255, 0.25);
  color: transparent;
}
</style>
