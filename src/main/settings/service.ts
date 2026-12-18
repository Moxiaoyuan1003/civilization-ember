/**
 * 整机设置持久化（主进程）。
 *
 * 设置落在数据根目录的 `settings.json`（与 `ember.db` 同级），
 * 这样"换机器/备份数据目录"时设置跟着走，不散落在别处。
 *
 * API Key 的处理：
 * - 落盘时用 Electron `safeStorage` 加密成 base64 字符串（Windows 走 DPAPI）；
 * - 读取时解密回明文给设置表单（表单里是密码框，渲染层只用于回显与测试）。
 * - 如果系统不支持加密（safeStorage 不可用），退化为明文存储并在日志里说明——
 *   宁可功能可用，也不要因为平台差异把设置写坏。
 *
 * 注意：这是"整机级设置"，与个人偏好（数据库 per-user 行）分开存。
 */

import { app, safeStorage } from 'electron'
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
  rmSync
} from 'node:fs'
import { join, dirname } from 'node:path'
import { getDataPaths } from '../storage/paths'
import type { AppSettings, AiSettings } from '@shared/types/settings'
import { DEFAULT_APP_SETTINGS } from '@shared/types/settings'
import type { SettingsService } from '@shared/contracts/settings'

/** 落盘结构：apiKey 单独存加密字段，其余原样 */
interface StoredSettings {
  ai: Omit<AiSettings, 'apiKey'> & { apiKeyEnc?: string }
  transcription: AppSettings['transcription']
  storage: AppSettings['storage']
}

/** 设置文件路径 */
function settingsFile(): string {
  return join(getDataPaths().root, 'settings.json')
}

/** 把默认值与已存值合并（只合并存在的键，缺的用默认） */
function mergeSettings(partial: Partial<AppSettings> | null): AppSettings {
  const base = structuredClone(DEFAULT_APP_SETTINGS)
  if (!partial) return base
  return {
    ai: { ...base.ai, ...(partial.ai ?? {}) },
    transcription: { ...base.transcription, ...(partial.transcription ?? {}) },
    storage: { ...base.storage, ...(partial.storage ?? {}) }
  }
}

/** 加密 API Key（不可用时原样返回并标记） */
function encryptKey(key: string): { value: string; encrypted: boolean } {
  if (!key) return { value: '', encrypted: false }
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return { value: safeStorage.encryptString(key).toString('base64'), encrypted: true }
    }
  } catch {
    // 加密失败退化为明文，下面统一处理
  }
  return { value: key, encrypted: false }
}

/** 解密 API Key */
function decryptKey(stored: StoredSettings['ai']): string {
  const enc = stored.apiKeyEnc
  if (!enc) return ''
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(enc, 'base64'))
    }
  } catch {
    // 解密失败（比如换了系统账户）→ 当作没有 Key，让用户重填
  }
  // 未加密的退化存储：直接当明文
  return enc
}

/** 读取设置（文件不存在或损坏时回退默认值） */
function readSettings(): AppSettings {
  const file = settingsFile()
  if (!existsSync(file)) return mergeSettings(null)
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<AppSettings> & {
      ai?: StoredSettings['ai']
    }
    if (!raw) return mergeSettings(null)
    const merged = mergeSettings(raw)
    // 解密 API Key
    if (raw.ai && typeof raw.ai === 'object') {
      merged.ai.apiKey = decryptKey(raw.ai as StoredSettings['ai'])
    }
    return merged
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[settings] 读取 settings.json 失败，使用默认值：', err)
    return mergeSettings(null)
  }
}

/** 写入设置（加密 API Key 后落盘） */
function writeSettings(settings: AppSettings): void {
  const file = settingsFile()
  const dir = dirname(file)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

  const { apiKey, ...aiRest } = settings.ai
  const enc = encryptKey(apiKey)
  const stored: StoredSettings = {
    ai: { ...aiRest, apiKeyEnc: enc.value },
    transcription: settings.transcription,
    storage: settings.storage
  }
  const tmp = `${file}.tmp`
  try {
    // 第 17 期：原子写——先写临时文件再改名，断电/崩溃时不会留下半个 settings.json
    writeFileSync(tmp, JSON.stringify(stored, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* 清理失败不影响抛出原始错误 */
    }
    throw err
  }
  if (!enc.encrypted && apiKey) {
    // eslint-disable-next-line no-console
    console.warn('[settings] safeStorage 不可用，API Key 以明文存入 settings.json')
  }
}

/** 当前生效设置（供主进程其它模块读取，如摄取转写参数） */
let cached: AppSettings | null = null

export function getCurrentSettings(): AppSettings {
  if (!cached) cached = readSettings()
  return cached
}

/** 设置服务实现（主进程） */
export class SettingsServiceImpl implements SettingsService {
  async getSettings(): Promise<AppSettings> {
    cached = readSettings()
    return structuredClone(cached)
  }

  async saveSettings(settings: AppSettings): Promise<void> {
    writeSettings(settings)
    cached = structuredClone(settings)
  }

  async testAi(settings?: AiSettings): Promise<{ ok: boolean; message: string }> {
    const s = settings ?? getCurrentSettings().ai
    if (s.provider === 'mock') {
      return { ok: true, message: '本地假实现可用（不联网，返回预置回答）' }
    }
    if (!s.baseUrl.trim()) return { ok: false, message: '未填写 API 基址' }
    if (!s.model.trim()) return { ok: false, message: '未填写模型名' }
    if (s.provider === 'cloud' && !s.apiKey.trim()) {
      return { ok: false, message: '未填写 API Key，无法连接云端服务' }
    }

    // 发一个最小请求（1 个 token）验证连通性与鉴权
    const url = buildChatUrl(s.baseUrl)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15000)
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(s.apiKey.trim() ? { Authorization: `Bearer ${s.apiKey.trim()}` } : {})
        },
        body: JSON.stringify({
          model: s.model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
          temperature: 0
        }),
        signal: controller.signal
      })
      if (!resp.ok) {
        const text = await resp.text().catch(() => '')
        return { ok: false, message: `连接失败：HTTP ${resp.status} ${text.slice(0, 200)}` }
      }
      return { ok: true, message: `连接成功：${s.baseUrl}（模型 ${s.model}）` }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, message: `连接失败：${msg}` }
    } finally {
      clearTimeout(timer)
    }
  }

  async testStoragePath(path: string): Promise<{ ok: boolean; message: string }> {
    if (!path.trim()) return { ok: false, message: '路径不能为空' }
    try {
      if (!existsSync(path)) {
        return { ok: false, message: `目录不存在：${path}` }
      }
      // 写一个探测文件确认可写
      const probe = join(path, `.ember-write-test-${Date.now()}`)
      writeFileSync(probe, 'ok', 'utf8')
      const { unlinkSync } = await import('node:fs')
      unlinkSync(probe)
      return { ok: true, message: `目录可写：${path}` }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, message: `目录不可写：${msg}` }
    }
  }
}

/**
 * 把用户填的基址补成 chat/completions 完整地址。
 * 兼容三种写法：`https://api.deepseek.com`、`.../v1`、`.../chat/completions`。
 */
export function buildChatUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '')
  if (base.endsWith('/chat/completions')) return base
  if (/\/v\d+$/.test(base)) return `${base}/chat/completions`
  return `${base}/chat/completions`
}

/** 初始化设置（启动时调一次，把缓存预热并确保文件可写） */
export function initSettings(): SettingsServiceImpl {
  const service = new SettingsServiceImpl()
  try {
    const current = getCurrentSettings()
    // 首次启动把默认设置落盘，用户之后能在数据目录看到 settings.json
    if (!existsSync(settingsFile())) {
      writeSettings(current)
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[settings] 初始化失败：', err)
  }
  void app // 保留 app 引用，避免 tree-shake 误删（实际未使用）
  return service
}
