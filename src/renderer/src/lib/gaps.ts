/**
 * 缺口检测纯函数（渲染层入口）。
 *
 * 实现已搬到 `@shared/lib/gaps`（主进程 AI 也要用），这里只做转发，
 * 保持渲染层既有的 `@/lib/gaps` 引用不变。
 */

export { detectGaps } from '@shared/lib/gaps'
