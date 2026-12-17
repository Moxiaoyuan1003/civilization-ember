/**
 * 应用设置服务接口（渲染层视角）。
 *
 * 第 14 期起接口统一到 `@shared/contracts/settings`（与主进程同一份契约），
 * 这里转出以保持页面侧 import 路径不变。
 */

export type { SettingsService } from '@shared/contracts/settings'
