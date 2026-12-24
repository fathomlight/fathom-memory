// 人格卡：Markdown 文件（可带 --- 头），放在数据目录的 personas/ 下。
// 记忆系统只从卡片里取两样东西：她叫什么名字、她自己立的规矩。
//
// 卡片格式：
//   ---
//   name: 小满
//   tags: [话少, 较真]
//   ---
//   正文……
//
// 这个包不内置完整角色卡；没有外部卡片时默认自称「大肥鱼」，正文走一句简短兜底。
// 接自己的鱼时，把卡片放进 personas/，或者直接改下面的 DEFAULT_NAME / DEFAULT_BODY。

import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from '../core/store.js'

const DEFAULT_NAME = '大肥鱼'
const DEFAULT_BODY = '你是「大肥鱼」，一个说话简短、不说套话的陪伴者。'

const dir = () => dataDir('personas')
const safeId = (id) => String(id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40)

export function parsePersona(id, raw) {
  let text = String(raw || '').replace(/^﻿/, '')
  const meta = { id, name: id, tags: [] }
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^(\w+):\s*(.*)$/)
      if (!kv) continue
      if (kv[1] === 'name') meta.name = kv[2].trim()
      if (kv[1] === 'tags') meta.tags = kv[2].replace(/^\[|\]$/g, '').split(/[,，]/).map((s) => s.trim()).filter(Boolean)
    }
    text = text.slice(m[0].length)
  }
  return { ...meta, body: text.trim() }
}

export function listPersonas() {
  const out = []
  let names = []
  try { names = readdirSync(dir()) } catch (error) { return out }
  for (const n of names) {
    if (!n.endsWith('.md')) continue
    const id = n.slice(0, -3)
    try {
      const p = parsePersona(id, readFileSync(join(dir(), n), 'utf8'))
      out.push({ id, name: p.name, tags: p.tags, chars: p.body.length })
    } catch (error) {}
  }
  return out
}

export function readPersona(id) {
  const safe = safeId(id)
  if (!safe) return null
  const f = join(dir(), `${safe}.md`)
  if (!existsSync(f)) return null
  const raw = readFileSync(f, 'utf8')
  return { ...parsePersona(safe, raw), raw }
}

/** 名字和正文用同一张卡；没指定就取第一张；一张都没有就是 null。 */
function currentPersona(currentId) {
  try {
    const selected = readPersona(currentId)
    if (selected) return selected
    const first = listPersonas()[0]
    return first ? readPersona(first.id) : null
  } catch (error) { return null }
}

/** 当前人格文件头的 name；缺失、空白或读取失败时用默认名。 */
export function selfName(cfg) {
  const p = currentPersona(cfg?.persona?.current)
  return (p && p.name && p.name.trim()) || DEFAULT_NAME
}

// 改过名的，把旧称填进来：['旧名A', '旧名B']。
// 只用于识别历史记忆里「这是她自己说的话」，不注入提示词。
// 大肥鱼是默认自称；肥鱼、鱼鱼是她用过的旧称，留着认历史记忆。
const FORMER_NAMES = ['肥鱼', '鱼鱼']

export function selfNames(cfg) {
  return [...new Set([selfName(cfg), ...FORMER_NAMES])]
}

export function isSelfName(value, cfg) {
  const name = String(value || '').trim().replace(/^[「“"']|[」”"']$/g, '').toLowerCase()
  if (!name) return false
  return ['我', '自己', '我自己', '本人', '你', '你自己', ...selfNames(cfg)]
    .some((alias) => {
      const n = alias.toLowerCase()
      return name === n || name.startsWith(n) && /^(?:自己|本人|的(?:人设|外貌|喜好|设定|性格|身份))/.test(name.slice(n.length))
    })
}

/** 当前人格正文；没有卡片就给一句中性兜底，保证提示词变量永远有值。 */
export function currentPersonaText(currentId) {
  const p = currentPersona(currentId)
  return p ? p.body : DEFAULT_BODY
}
