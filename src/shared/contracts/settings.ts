/**
 * 设置服务契约（渲染层与主进程共用）。
 *
 * 第 14 期起设置不再放在渲染层内存里：整机设置（AI 接线 / 转写 / 存储）
 * 落到主进程的数据目录 `settings.json`，API Key 用系统密钥库加密后存盘。
 *
 * 与 `storage.ts` 的 IPC 套路一致：单一通道 + 方法名白名单 + 统一信封。
 */

import type { AiSettings, AppSettings } from '@shared/types/settings'

export interface SettingsService {
  /** 读取整机设置（无则返回默认值） */
  getSettings(): Promise<AppSettings>
  /** 保存整机设置 */
  saveSettings(settings: AppSettings): Promise<void>
  /**
   * 测试 AI 接线是否可用（发一个最小请求）。
   * @param settings 可选：用当前表单里的值测试（不要求先保存）
   * @returns 成功返回 true 与提示语；失败返回 false 与原因
   */
  testAi(settings?: AiSettings): Promise<{ ok: boolean; message: string }>
  /** 校验存储目录是否存在且可写 */
  testStoragePath(path: string): Promise<{ ok: boolean; message: string }>
}

/** IPC 通道名 */
export const SETTINGS_CHANNEL = 'settings:invoke'

/** 方法白名单（主进程校验用） */
export const SETTINGS_METHODS = ['getSettings', 'saveSettings', 'testAi', 'testStoragePath'] as const

export type SettingsMethod = (typeof SETTINGS_METHODS)[number]
