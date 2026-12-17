/**
 * OpenAI 兼容协议的流式解析（不依赖 Electron，可被探针单独测）。
 *
 * 为什么单独拆一个文件：SSE 解析是纯逻辑，抽出来既能被主进程服务复用，
 * 也能在 `.probe/` 里用本地 HTTP 服务器直接验证——不用起整个 Electron。
 */

/**
 * 解析 OpenAI 兼容的 SSE 流，逐段回调 delta。
 *
 * @param url 完整 chat/completions 地址
 * @param apiKey API Key（为空则不带 Authorization）
 * @param body 请求体（会强制加 stream:true）
 * @param signal 中止信号（取消用）
 * @param onDelta 增量回调
 * @returns 完整回答文本
 */
export async function streamChatCompletion(
  url: string,
  apiKey: string,
  body: unknown,
  signal: AbortSignal,
  onDelta: (delta: string) => void
): Promise<string> {
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : {})
    },
    body: JSON.stringify({ ...(body as object), stream: true }),
    signal
  })

  if (!resp.ok) {
    const text = await resp.text().catch(() => '')
    throw new Error(`AI 服务返回 HTTP ${resp.status}：${text.slice(0, 300)}`)
  }
  if (!resp.body) throw new Error('AI 服务没有返回流式响应体')

  const reader = resp.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let full = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    // SSE 以空行分隔事件；逐个事件解析
    let idx: number
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const event = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      for (const line of event.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const payload = trimmed.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        try {
          const json = JSON.parse(payload) as {
            choices?: { delta?: { content?: string } }[]
          }
          const delta = json.choices?.[0]?.delta?.content
          if (delta) {
            full += delta
            onDelta(delta)
          }
        } catch {
          // 忽略无法解析的 SSE 行（有些服务会夹带注释行）
        }
      }
    }
  }
  return full
}
