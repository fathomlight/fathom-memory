// 文字处理的小工具。

/** 去掉孤立的代理字符：按 UTF-16 截断会把 emoji 劈成两半，这种字符串发给模型会被整轮 400（#151）。 */
export function cleanText(text) {
  const s = String(text ?? '')
  return s.isWellFormed() ? s : s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
}

/** 按字符截断，不会切开 emoji。 */
export const clipText = (text, n) => [...cleanText(text)].slice(0, n).join('')

/**
 * 清理提示词内容块里的文字。
 * `input_audio` 是模型网关不认的块（Rust 端只接受 text / image_url / file），
 * 原样发过去会让整轮请求 422。语音正文已经由 ASR 转成文字，这里降级成占位符，
 * 既保住这一轮其他内容，也不会把整条消息打回去。
 */
export const cleanContent = (content) => content.map((c) => {
  if (c?.type === 'text') return { ...c, text: cleanText(c.text) }
  if (c?.type === 'input_audio') return { type: 'text', text: '[语音]' }
  return c
})
