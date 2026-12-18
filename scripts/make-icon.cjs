/**
 * 生成应用图标（build/icon.ico）。
 *
 * 设计：深色圆角方底（#0d1117）+ 琥珀色火焰（与界面主题 --ember-500 同色系）。
 * 产物是 Windows 的 ICO 容器，内含多尺寸 PNG（16/24/32/48/64/128/256）。
 * 只依赖已装的 @napi-rs/canvas，不引额外工具。
 *
 * 用法：node scripts/make-icon.cjs
 */
const fs = require('fs')
const path = require('path')
const { createCanvas } = require('@napi-rs/canvas')

/** 需要打进 ICO 的尺寸（Windows 各场景取用） */
const SIZES = [16, 24, 32, 48, 64, 128, 256]

/** 画一个尺寸为 size 的图标，返回 PNG Buffer */
function renderPng(size) {
  const canvas = createCanvas(size, size)
  const ctx = canvas.getContext('2d')
  const s = size / 256 // 以 256 为基准缩放

  // 圆角方底
  const radius = 48 * s
  const pad = 8 * s
  ctx.beginPath()
  roundRect(ctx, pad, pad, 256 * s - pad * 2, 256 * s - pad * 2, radius)
  ctx.closePath()
  const bg = ctx.createLinearGradient(0, 0, 0, 256 * s)
  bg.addColorStop(0, '#161b22')
  bg.addColorStop(1, '#0d1117')
  ctx.fillStyle = bg
  ctx.fill()

  // 描边：让深色图标在浅色任务栏上也有边界
  ctx.lineWidth = Math.max(1, 4 * s)
  ctx.strokeStyle = 'rgba(245, 158, 11, 0.28)'
  ctx.stroke()

  // 外焰（琥珀 → 橙）
  const outer = ctx.createLinearGradient(128 * s, 52 * s, 128 * s, 208 * s)
  outer.addColorStop(0, '#fde68a')
  outer.addColorStop(0.35, '#fbbf24')
  outer.addColorStop(0.75, '#f59e0b')
  outer.addColorStop(1, '#ea580c')
  ctx.beginPath()
  ctx.moveTo(128 * s, 48 * s) // 焰尖
  ctx.bezierCurveTo(150 * s, 86 * s, 196 * s, 112 * s, 196 * s, 154 * s)
  ctx.bezierCurveTo(196 * s, 190 * s, 166 * s, 212 * s, 128 * s, 212 * s)
  ctx.bezierCurveTo(90 * s, 212 * s, 60 * s, 190 * s, 60 * s, 154 * s)
  ctx.bezierCurveTo(60 * s, 124 * s, 86 * s, 108 * s, 100 * s, 80 * s)
  ctx.bezierCurveTo(106 * s, 92 * s, 114 * s, 98 * s, 120 * s, 100 * s)
  ctx.bezierCurveTo(120 * s, 78 * s, 122 * s, 62 * s, 128 * s, 48 * s)
  ctx.closePath()
  ctx.fillStyle = outer
  ctx.fill()

  // 内焰（亮黄白）
  const inner = ctx.createLinearGradient(128 * s, 118 * s, 128 * s, 198 * s)
  inner.addColorStop(0, '#fffbeb')
  inner.addColorStop(1, '#fde68a')
  ctx.beginPath()
  ctx.moveTo(128 * s, 118 * s)
  ctx.bezierCurveTo(144 * s, 142 * s, 158 * s, 154 * s, 158 * s, 172 * s)
  ctx.bezierCurveTo(158 * s, 190 * s, 145 * s, 200 * s, 128 * s, 200 * s)
  ctx.bezierCurveTo(111 * s, 200 * s, 98 * s, 190 * s, 98 * s, 172 * s)
  ctx.bezierCurveTo(98 * s, 152 * s, 116 * s, 140 * s, 128 * s, 118 * s)
  ctx.closePath()
  ctx.fillStyle = inner
  ctx.fill()

  // 飘出的火星
  ctx.beginPath()
  ctx.arc(196 * s, 84 * s, 5 * s, 0, Math.PI * 2)
  ctx.fillStyle = '#fbbf24'
  ctx.fill()
  ctx.beginPath()
  ctx.arc(58 * s, 100 * s, 3.5 * s, 0, Math.PI * 2)
  ctx.fillStyle = 'rgba(251, 191, 36, 0.75)'
  ctx.fill()

  return canvas.toBuffer('image/png')
}

/** 画圆角矩形路径（ctx.roundRect 旧版 canvas 不一定有，手写保险） */
function roundRect(ctx, x, y, w, h, r) {
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
}

/** 把多张 PNG 打成一个 ICO 容器 */
function buildIco(entries) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0) // 保留位
  header.writeUInt16LE(1, 2) // 类型 1 = 图标
  header.writeUInt16LE(entries.length, 4)

  const dir = Buffer.alloc(16 * entries.length)
  let offset = 6 + dir.length
  const bodies = []
  entries.forEach((e, i) => {
    const base = i * 16
    // 尺寸 256 在目录里写 0
    dir.writeUInt8(e.size === 256 ? 0 : e.size, base)
    dir.writeUInt8(e.size === 256 ? 0 : e.size, base + 1)
    dir.writeUInt8(0, base + 2) // 调色板数
    dir.writeUInt8(0, base + 3) // 保留
    dir.writeUInt16LE(1, base + 4) // 平面数
    dir.writeUInt16LE(32, base + 6) // 位深
    dir.writeUInt32LE(e.png.length, base + 8)
    dir.writeUInt32LE(offset, base + 12)
    offset += e.png.length
    bodies.push(e.png)
  })

  return Buffer.concat([header, dir, ...bodies])
}

function main() {
  const root = path.resolve(__dirname, '..')
  const outDir = path.join(root, 'build')
  fs.mkdirSync(outDir, { recursive: true })

  const entries = SIZES.map((size) => ({ size, png: renderPng(size) }))
  const ico = buildIco(entries)
  const icoPath = path.join(outDir, 'icon.ico')
  fs.writeFileSync(icoPath, ico)

  // 顺手留一张 256 的 PNG，方便 README / 其它平台取用
  const pngPath = path.join(outDir, 'icon.png')
  fs.writeFileSync(pngPath, entries[entries.length - 1].png)

  console.log(`已生成 ${icoPath}（${SIZES.length} 个尺寸，${(ico.length / 1024).toFixed(1)} KB）`)
  console.log(`已生成 ${pngPath}`)
}

main()
