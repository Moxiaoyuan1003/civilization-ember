/**
 * 主进程文件日志（第 17 期）。
 *
 * 为什么要有它：在此之前所有日志只走 console，打包成 exe 后用户看不到控制台，
 * 出了问题（库损坏、侧车失败、AI 超时）没有任何痕迹可查。
 * 现在统一写到数据目录的 `logs/main-YYYY-MM-DD.log`，按天分文件；
 * 数据目录里早就建好了 logs/，只是一直没人往里写。
 *
 * 设计取舍：
 * - 同步追加写（appendFileSync）而不是流：日志量小，同步写不会丢最后几行，
 *   退出瞬间的报错也能落盘；
 * - 单文件超过 MAX_BYTES 就换下一个序号文件，避免长期运行把磁盘写满；
 * - 写日志失败绝不能反过来影响业务（catch 后只回退 console）。
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getDataPaths } from './storage/paths'

/** 单文件上限（超过就滚动） */
const MAX_BYTES = 2 * 1024 * 1024

/** 模块加载时就抓住原始 console：装日志钩子后写文件仍走它，避免递归 */
const raw = {
  log: console.log.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console)
}

/** 当前日志文件路径（按天 + 超限滚动） */
function logFilePath(): string {
  const { logsDir } = getDataPaths()
  if (!existsSync(logsDir)) mkdirSync(logsDir, { recursive: true })
  const day = new Date().toISOString().slice(0, 10)
  let file = join(logsDir, `main-${day}.log`)
  try {
    if (existsSync(file) && statSync(file).size >= MAX_BYTES) {
      const rolled = join(logsDir, `main-${day}.${Date.now()}.log`)
      renameSync(file, rolled)
    }
  } catch {
    // 滚动失败就继续写原文件，不影响主流程
  }
  return file
}

/** 把任意值转成一行文本 */
function formatArg(arg: unknown): string {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}\n${arg.stack ?? ''}`
  if (typeof arg === 'string') return arg
  try {
    return JSON.stringify(arg)
  } catch {
    return String(arg)
  }
}

function append(level: 'INFO' | 'WARN' | 'ERROR', args: unknown[]): void {
  try {
    appendFileSync(
      logFilePath(),
      `[${new Date().toISOString()}] [${level}] ${args.map(formatArg).join(' ')}\n`,
      'utf8'
    )
  } catch {
    // 日志写失败不影响业务
  }
}

function write(level: 'INFO' | 'WARN' | 'ERROR', args: unknown[]): void {
  if (level === 'ERROR') raw.error(...args)
  else if (level === 'WARN') raw.warn(...args)
  else raw.log(...args)
  append(level, args)
}

export const logger = {
  info: (...args: unknown[]): void => write('INFO', args),
  warn: (...args: unknown[]): void => write('WARN', args),
  error: (...args: unknown[]): void => write('ERROR', args)
}

/**
 * 接管 console：所有既有代码里的 console.log/warn/error 照常输出到控制台，
 * 同时落进日志文件——不用去改几十处散落的 console 调用。
 */
export function installConsoleToFile(): void {
  console.log = (...args: unknown[]): void => {
    raw.log(...args)
    append('INFO', args)
  }
  console.warn = (...args: unknown[]): void => {
    raw.warn(...args)
    append('WARN', args)
  }
  console.error = (...args: unknown[]): void => {
    raw.error(...args)
    append('ERROR', args)
  }
}

/**
 * 安装全局异常兜底：未捕获异常与未处理的 Promise 拒绝都写日志。
 * 不退出进程——桌面应用"能继续用"比"立刻崩掉"对用户更友好。
 */
export function installGlobalErrorHandlers(): void {
  process.on('uncaughtException', (err) => {
    logger.error('[global] 未捕获异常：', err)
  })
  process.on('unhandledRejection', (reason) => {
    logger.error('[global] 未处理的 Promise 拒绝：', reason)
  })
}
