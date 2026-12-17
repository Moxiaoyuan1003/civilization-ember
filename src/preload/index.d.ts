/**
 * 全局类型声明：把 preload 暴露的 ember 对象类型挂到 window 上，
 * 让渲染层能拿到类型提示。
 *
 * 几个 invoke 方法形状完全一致（单通道 + 方法名 + 参数数组 → 信封），
 * 差别只是打到哪个服务。加服务时两边同步加一行即可。
 */
export interface EmberApi {
  getVersion: () => string
  getPlatform: () => string
  windowControl: (action: 'minimize' | 'maximize-toggle' | 'close') => void
  /** 调用主进程存储服务的方法；返回统一信封 */
  storageInvoke: (
    method: string,
    args: unknown[]
  ) => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>
  /** 调用主进程摄取服务的方法（选文件 / 导入 / 抓网页 / 监控目录） */
  ingestInvoke: (
    method: string,
    args: unknown[]
  ) => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>
  /** 调用主进程文档服务（阅读器取正文） */
  documentInvoke: (
    method: string,
    args: unknown[]
  ) => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>
  /** 调用主进程设置服务（整机设置读写 / 测试连接） */
  settingsInvoke: (
    method: string,
    args: unknown[]
  ) => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>
  /** 调用主进程 AI 服务（问答，流式增量走 aiOnStream） */
  aiInvoke: (
    method: string,
    args: unknown[]
  ) => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>
  /**
   * 订阅 AI 流式事件；返回取消订阅函数。
   * 事件形如 { requestId, type:'delta'|'done'|'error', ... }。
   */
  aiOnStream: (cb: (event: unknown) => void) => () => void
}

declare global {
  interface Window {
    ember: EmberApi
  }
}
