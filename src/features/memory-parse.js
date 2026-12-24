// 纯函数模块：模型 JSON 容错解析、关系归一化、压缩分簇与校验。
// 无状态、无数据库依赖，可独立引用与单测。

import { randomUUID } from 'node:crypto'
import { isPermanentTier } from './memory-rules.js'
import { isCurrent, saidTime, looksLikeRuleMemory, parseValidityDate } from './memory-text.js'

/** 解析「回顾」的模型输出：{insights:[], style:[]}；老格式的纯数组当作 insights。 */
export function parseReflection(out) {
  const str = (t) => String(typeof t === 'string' ? t : t?.text || '').trim()
  const obj = String(out || '').match(/\{[\s\S]*\}/)
  if (obj) {
    try {
      const j = JSON.parse(obj[0])
      if (Array.isArray(j.insights) || Array.isArray(j.style)) {
        return { insights: (j.insights || []).map(str).filter(Boolean), style: (j.style || []).map(str).filter(Boolean) }
      }
    } catch (error) {}
  }
  const arr = String(out || '').match(/\[[\s\S]*\]/)
  try {
    return { insights: arr ? JSON.parse(arr[0]).map(str).filter(Boolean) : [], style: [] }
  } catch (error) {
    return { insights: [], style: [] }
  }
}

/** 解析提炼结果：容忍前后的废话、多余的逗号和被截断的结尾。解析不出来返回 null。 */
export function parseFacts(out) {
  const s = String(out || '')
  const start = s.includes('[{') ? s.indexOf('[{') : s.indexOf('[')
  if (start < 0) return null
  const body = s.slice(start)
  const clean = (x) => x.replace(/,\s*([\]}])/g, '$1')
  const whole = body.slice(0, body.lastIndexOf(']') + 1)
  const cut = clean(body.slice(0, body.lastIndexOf('}') + 1))
  for (const text of [whole, clean(whole), cut ? cut + ']' : '']) {
    try {
      const arr = JSON.parse(text)
      if (Array.isArray(arr)) return arr
    } catch (error) {}
  }
  return null
}

/**
 * 模型输出里的 JSON 有两种常见脏法：字符串里带了没转义的换行/制表符，
 * 以及预算吃满被截断（最后一条没写完、外层大括号没闭合）。
 * 前者直接替换成空格，后者按「最后一个完整元素」切断再补齐括号。
 */
function sanitizeJson(text) {
  let out = ''
  let inStr = false
  let esc = false
  for (const c of String(text || '')) {
    if (inStr) {
      if (esc) { out += c; esc = false; continue }
      if (c === '\\') { out += c; esc = true; continue }
      if (c === '"') { inStr = false; out += c; continue }
      out += /[\n\r\t]/.test(c) ? ' ' : c
      continue
    }
    if (c === '"') inStr = true
    out += c
  }
  return out
}

/** 被截断的 JSON：丢掉最后半个元素，把没闭合的括号补齐，返回能解析的字符串。 */
export function repairTruncatedJson(text) {
  const s = String(text || '')
  let inStr = false
  let esc = false
  const stack = []
  let safe = -1
  let safeStack = []
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') { inStr = true; continue }
    if (c === '{' || c === '[') { stack.push(c); continue }
    if (c === '}' || c === ']') {
      stack.pop()
      safe = i + 1
      safeStack = stack.slice()
    }
  }
  if (!stack.length && !inStr) return s
  if (safe < 0) return ''
  const head = s.slice(0, safe).replace(/[,:]\s*$/, '')
  let out = head
  for (let i = safeStack.length - 1; i >= 0; i--) out += safeStack[i] === '{' ? '}' : ']'
  return out
}

function asExtraction(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null
  if (Array.isArray(result.facts)) return result
  if (Array.isArray(result.people) || Array.isArray(result.relations) || (result.chat && typeof result.chat === 'object' && !Array.isArray(result.chat))) return { ...result, facts: [] }
  return null
}

// 新格式和旧版纯数组都可读，旧模型不需要一次性迁移。
export function parseExtraction(out) {
  const text = sanitizeJson(String(out || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''))
  const clean = (x) => x.replace(/,\s*([\]}])/g, '$1')
  const brace = text.indexOf('{')
  const bracket = text.indexOf('[')
  const objectFirst = brace >= 0 && (bracket < 0 || brace < bracket)
  if (objectFirst) {
    const body = text.slice(brace)
    const end = body.lastIndexOf('}')
    const attempts = []
    if (end > 0) attempts.push(body.slice(0, end + 1))
    attempts.push(body, repairTruncatedJson(body))
    for (const raw of attempts) {
      if (!raw) continue
      for (const candidate of [raw, clean(raw)]) {
        try {
          const result = asExtraction(JSON.parse(candidate))
          if (result) return result
        } catch (error) { /* 换下一种切法 */ }
      }
    }
    // 对象壳坏得没法救时，单独把这批 facts 抠出来
    const facts = parseFacts(out)
    return facts ? { facts } : null
  }
  const facts = parseFacts(out)
  return facts ? { facts } : null
}

/**
 * 校验模型提炼的人物关系。身份由程序定：依据必须是这批真说过话的人，
 * 而且本人或主人说的才算，别人传的不记。不合格返回 null。
 */
export function normalizeRelation(x, { chatId = '', names = new Map(), owner = '' } = {}) {
  const word = (v) => (typeof v === 'string' ? v.trim() : '')
  const subj = word(x?.subj)
  const pred = word(x?.pred)
  const obj = word(x?.obj)
  if (!subj || !pred || !obj || subj === obj || [subj, pred, obj].some((v) => v.length > 20) || looksLikeRuleMemory(pred)) return null
  const qqOf = (v) => (/^\d+$/.test(String(v ?? '')) ? String(v) : '')
  const subjQq = qqOf(x.subj_qq)
  const objQq = qqOf(x.obj_qq)
  const author = String(x.speaker || (chatId.startsWith('private:') ? chatId.slice(8) : ''))
  if (!names.has(author)) return null
  const who = names.get(author)
  if (author !== String(owner) && subjQq !== author && objQq !== author && subj !== who && obj !== who) return null
  const now = Date.now()
  const validFrom = parseValidityDate(x?.validFrom, now)
  const validUntil = parseValidityDate(x?.validUntil, now)
  return {
    id: randomUUID().slice(0, 8),
    subj,
    subjQq,
    pred,
    obj,
    objQq,
    chatId,
    speaker: author,
    at: now,
    ...(validFrom !== undefined ? { validFrom } : {}),
    ...(validUntil !== undefined ? { validUntil } : {}),
  }
}

// ---------------- 记忆压缩：细节淡化 → 长期印象 ----------------
/** 压缩参数：每次整理最多调几次模型（成本上限）、每簇最少/最多几条、印象长度与敏感词。 */
export const COMPRESS = { maxCallsPerRun: 2, minItems: 4, maxItems: 8, minChars: 8, maxChars: 120, keepImportance: 0.75 }
const COMPRESS_SENSITIVE = /密码|口令|验证码|token|api.?key|secret|身份证|银行卡/i

/**
 * 选可压缩的簇（纯函数，方便测试）：只压同「可见性来源 + about」的旧细节。
 * - 只收 source = auto / event / diary（手动、导入、面板、长期印象都不压）
 * - 年龄 >= afterDays、未过时、未压缩过、tier 不是 core
 * - 普通记忆按 chatId 分簇，群公共记忆按群分簇；不同 chatId 绝不混在一簇
 * @returns {Array<{key:string, chatId:string, scope:string, about:string, aboutName:string, ids:string[], items:object[]}>}
 */
export function compressionClusters (items, { now = Date.now(), afterDays = 14, minItems = COMPRESS.minItems } = {}) {
  const days = Math.max(0, Number(afterDays) || 0)
  const cutoff = now - days * 86400_000
  const by = new Map()
  for (const m of Array.isArray(items) ? items : []) {
    if (!m || !isCurrent(m, now) || m.kind === 'seen' || m.compressedAt || m.followUp) continue
    if (isPermanentTier(m.tier) || m.source === 'abstract') continue
    if ((Number(m.importance) || 0) >= COMPRESS.keepImportance) continue
    if (m.tier === 3) continue
    if (!['auto', 'event', 'diary'].includes(String(m.source || ''))) continue
    const at = saidTime(m) || 0
    if (!at || at > cutoff) continue
    const group = m.scope === 'group'
    const chatId = String(m.chatId || '')
    const about = String(m.about || '')
    const key = `${group ? 'group' : 'normal'}|${chatId}|${about}`
    if (!by.has(key)) by.set(key, { key, chatId, scope: group ? 'group' : '', about, aboutName: '', items: [] })
    const c = by.get(key)
    if (!c.aboutName && m.aboutName) c.aboutName = String(m.aboutName)
    c.items.push(m)
  }
  const out = []
  for (const c of by.values()) {
    if (c.items.length < Math.max(2, Number(minItems) || COMPRESS.minItems)) continue
    c.items.sort((a, b) => (saidTime(a) || 0) - (saidTime(b) || 0))
    const items = c.items.slice(-COMPRESS.maxItems)
    const abouts = new Set(items.map((m) => String(m.about || '')))
    const about = abouts.size === 1 ? [...abouts][0] : ''
    out.push({ key: c.key, chatId: c.chatId, scope: c.scope, about, aboutName: about ? c.aboutName : '', ids: items.map((m) => String(m.id)), items })
  }
  out.sort((a, b) => a.key.localeCompare(b.key))
  return out
}

/** 解析模型输出 {"text":"长期印象"}；坏 JSON / 缺 text 返回空串。 */
export function parseAbstract (out) {
  const hit = String(out || '').match(/\{[\s\S]*\}/)
  if (!hit) return ''
  try {
    const j = JSON.parse(hit[0])
    const t = typeof j === 'string' ? j : (j && (j.text ?? j.abstract ?? j.impression))
    return String(t || '').replace(/\s+/g, ' ').trim()
  } catch (error) {
    return ''
  }
}

/**
 * 校验模型写的长期印象（模型输出不可信）：长度 8~120、不含敏感词、不包含源记忆里没有的数字。
 * @returns {{ok:boolean, text?:string, message?:string}}
 */
export function checkAbstractText (text, sourceTexts = []) {
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  const chars = [...t.replace(/\s/g, '')]
  if (chars.length < COMPRESS.minChars) return { ok: false, message: `太短（${chars.length} 字）` }
  if (chars.length > COMPRESS.maxChars) return { ok: false, message: `太长（${chars.length} 字）` }
  if (COMPRESS_SENSITIVE.test(t)) return { ok: false, message: '含敏感词' }
  const source = (Array.isArray(sourceTexts) ? sourceTexts : [sourceTexts]).join(' ')
  const known = new Set([...source.matchAll(/\d{2,}/g)].map((m) => m[0]))
  for (const n of [...t.matchAll(/\d{2,}/g)].map((m) => m[0])) {
    if (!known.has(n)) return { ok: false, message: `出现源记忆里没有的数字 ${n}` }
  }
  return { ok: true, text: t }
}
