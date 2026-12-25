// 纯函数模块：倒排索引、BM25 + 语义概念桥接 + FTS5/向量 RRF 融合打分、艾宾浩斯遗忘曲线与情绪倍率。
// 无 store 闭包状态，可独立引用与单测。

import { dataDir, readJson } from '../core/store.js'
import { isFactTier, isPermanentTier } from './memory-rules.js'
import {
  isCurrent,
  saidTime,
  validFromOf,
  validUntilOf,
  pastWindow,
  tokenize,
  similarity,
  conflicting,
  isPersonalMemory,
} from './memory-text.js'
import { expandQueryTerms } from './memory-synonyms.js'

export const RELATED_MIN_SCORE = 0.8
export const RELATED_LIMIT = 6
// 向量关联（联想）：建边阈值、每条最多几条边、召回时最多带几条、每次点开边涨多少。
export const ASSOC_MIN_SIM = 0.45
export const ASSOC_LIMIT = 4
export const ASSOC_RECALL_LIMIT = 3
// 联想跳数：A→B 是 1 跳，A→B→C 是 2 跳。默认 2 跳，硬上限 3 跳防套娃。
export const ASSOC_HOPS = 2
export const ASSOC_HOPS_MAX = 3
export const ASSOC_HOP_DECAY = 0.55
export const ASSOC_BUMP = 0.01
export const ASSOC_BUMP_EVERY = 5
// 行为驱动的档位升档参数
export const TIER_GROW = { enabled: true, perDay: 0.02, minHitDays: 3, cap: 0.85, assocPerHitDay: 2, tier2: { hitDays: 5, imp: 0.6 }, tier3: { hitDays: 10, imp: 0.75 } }

/** 所有删除、遗忘、过时和容量清理都在保存时收拾引用。 */
export function cleanRelated(items) {
  const active = new Map(items.filter((m) => isCurrent(m) && m.kind !== 'seen').map((m) => [m.id, m]))
  for (const m of items) {
    if (!Array.isArray(m.related)) continue
    m.related = [...new Set(m.related)].filter((id) => id !== m.id && active.has(m.id) && active.get(id)?.related?.includes(m.id)).slice(0, RELATED_LIMIT)
  }
  for (const m of items) if (m.related) m.related = m.related.filter((id) => active.get(id)?.related?.includes(m.id))
}

/** 建边签名：条目集合 + 每条的文字哈希 + 已建向量覆盖的条目集合。 */
export function assocSignature(items, vectorIds) {
  const list = Array.isArray(items) ? items : []
  let h = 2166136261
  const mix = (text) => {
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i)
      h = Math.imul(h, 16777619)
    }
  }
  for (const m of list) mix(String(m.id) + '\u0001' + String(m.text || ''))
  const covered = [...(vectorIds || [])].map(String).sort()
  mix('\u0002' + covered.join(','))
  return `${list.length}:${covered.length}:${(h >>> 0).toString(36)}`
}

/** 联想边清理：双向、失效即清。 */
export function cleanAssocMap(map, items, limit = ASSOC_LIMIT) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {}
  const active = new Set(items.filter((m) => isCurrent(m) && m.kind !== 'seen').map((m) => String(m.id)))
  const out = {}
  for (const [id, edges] of Object.entries(map)) {
    if (!active.has(String(id)) || !Array.isArray(edges)) continue
    const seen = new Set()
    const list = []
    for (const e of edges) {
      const other = Array.isArray(e) ? String(e[0] || '') : String(e?.id || '')
      const w = Math.max(0, Math.min(1, Number(Array.isArray(e) ? e[1] : e?.w) || 0))
      const walks = Math.max(0, Math.round(Number(Array.isArray(e) ? e[2] : e?.count) || 0))
      if (!other || other === id || seen.has(other) || !active.has(other)) continue
      const back = Array.isArray(map[other]) ? map[other] : []
      if (!back.some((x) => (Array.isArray(x) ? String(x[0]) : String(x?.id || '')) === id)) continue
      seen.add(other)
      list.push([other, Math.round(w * 1000) / 1000, walks])
    }
    if (list.length) out[id] = list.sort((a, b) => b[1] - a[1]).slice(0, limit)
  }
  return out
}

/** 建索引：返回 { docs, df, postings, byId, idToPos, byAbout, avgLen, N }。 */
export function buildIndex(items) {
  const df = new Map()
  const postings = new Map()
  const byId = new Map()
  const idToPos = new Map()
  const byAbout = new Map()
  const docs = items.map((it, pos) => {
    const toks = tokenize(`${it.text} ${it.kind === 'seen' ? `${it.meta?.title || ''} ${it.meta?.author || ''}` : ''} ${(it.tags || []).join(' ')} ${it.aboutName || ''}`)
    const tf = new Map()
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1)
    for (const t of tf.keys()) {
      df.set(t, (df.get(t) || 0) + 1)
      let list = postings.get(t)
      if (!list) { list = []; postings.set(t, list) }
      list.push(pos)
    }
    const doc = { it, tf, len: toks.length || 1 }
    if (it?.id) {
      byId.set(it.id, doc)
      idToPos.set(it.id, pos)
    }
    if (it?.about) {
      const key = String(it.about)
      let list = byAbout.get(key)
      if (!list) { list = []; byAbout.set(key, list) }
      list.push(pos)
    }
    return doc
  })
  const avgLen = docs.reduce((s, d) => s + d.len, 0) / (docs.length || 1)
  return { docs, df, postings, byId, idToPos, byAbout, avgLen, N: docs.length }
}

/** 召回与只读推荐共用的来源/人物可见性；平台标签不参与权限。 */
export function memoryVisible(item, o = {}) {
  const has = (values, id) => (Array.isArray(values) ? values : values ? [values] : []).map(String).includes(String(id))
  if (item.kind === 'gist' && (!o.gistChatId || item.chatId !== o.gistChatId)) return false
  const group = item.scope === 'group'
  if (group && (!String(item.chatId || '').startsWith('group:') || item.about)) return false
  if (group && !o.includeGroup && (!o.groupChatId || item.chatId !== o.groupChatId)) return false
  if (!group && o.ownerScope === false && String(item.chatId || '') !== String(o.scopeChatId || '')) return false
  if (!group && item.about && has(o.excludeAbout, item.about)) return false
  if (!group && o.onlyAbout && item.about && !has(o.onlyAbout, item.about)) return false
  if (!group && o.requireAbout && !item.about) return false
  return true
}

/**
 * 检索：BM25 + 离线语义概念桥接 + SQLite FTS5/向量 RRF 融合 + 多因子排序 + 多跳联想。
 */
export function search(idx, query, o = {}) {
  const q = [...new Set(tokenize(query))]
  const qSet = new Set(q)
  const expanded = o.semanticExpand === false ? [] : expandQueryTerms(query).filter((e) => !qSet.has(e.term))
  const now = o.now ?? Date.now()
  const aboutSet = new Set((Array.isArray(o.about) ? o.about : o.about ? [o.about] : []).map(String))
  const minRelevance = Math.max(0, Math.min(1, Number(o.minRelevance) || 0))
  const vectors = new Map()
  if (Array.isArray(o.vectorHits)) for (const hit of o.vectorHits) {
    if (hit && Number.isFinite(hit.similarity) && hit.similarity >= Math.max(0.55, minRelevance) && (!vectors.has(hit.id) || vectors.get(hit.id) < hit.similarity)) vectors.set(hit.id, hit.similarity)
  }
  const k1 = 1.4
  const b = 0.7
  const scored = []
  const period = o.period === undefined ? pastWindow(query, now) : o.period
  const isEligible = (it) => {
    if (!it || !memoryVisible(it, o)) return false
    if (!o.includeInvalid) {
      if (!isCurrent(it, now) && !period) return false
      if (period) {
        const from = validFromOf(it) || 0
        const until = validUntilOf(it) ?? Infinity
        if (from >= period.end || until <= period.start || until <= from) return false
      }
    }
    return true
  }
  const getEligibleById = (id) => {
    const key = String(id || '')
    if (!key) return null
    const doc = idx.byId ? idx.byId.get(key) : idx.docs.find((x) => x.it.id === key)
    if (!doc || !isEligible(doc.it)) return null
    return doc.it
  }
  let candidates
  if (idx.postings) {
    const candIndices = new Set()
    for (const t of q) {
      const list = idx.postings.get(t)
      if (list) for (const pos of list) candIndices.add(pos)
    }
    for (const { term } of expanded) {
      const list = idx.postings.get(term)
      if (list) for (const pos of list) candIndices.add(pos)
    }
    for (const id of vectors.keys()) {
      const pos = idx.idToPos?.get(id)
      if (pos !== undefined) candIndices.add(pos)
    }
    if (o.allowAboutOnly && aboutSet.size && idx.byAbout) {
      for (const ab of aboutSet) {
        const list = idx.byAbout.get(ab)
        if (list) for (const pos of list) candIndices.add(pos)
      }
    }
    candidates = []
    for (const pos of candIndices) {
      const d = idx.docs[pos]
      if (d) candidates.push(d)
    }
  } else {
    candidates = idx.docs
  }
  for (const d of candidates) {
    const it = d.it
    if (!isEligible(it)) continue
    let exactScore = 0
    let semScore = 0
    let exactMatched = 0
    const why = []
    for (const t of q) {
      const f = d.tf.get(t)
      if (!f) continue
      const n = idx.df.get(t) || 0
      const idf = Math.log(1 + (idx.N - n + 0.5) / (n + 0.5))
      const part = idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.len / idx.avgLen))
      exactScore += part
      exactMatched++
      why.push([t, part])
    }
    if (expanded.length) {
      for (const { term, weight } of expanded) {
        const f = d.tf.get(term)
        if (!f) continue
        const n = idx.df.get(term) || 0
        const idf = Math.log(1 + (idx.N - n + 0.5) / (n + 0.5))
        const part = idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.len / idx.avgLen)) * weight
        semScore += part
        why.push([term, part])
      }
    }
    const s = exactScore + semScore
    const aboutHit = Boolean(it.about) && aboutSet.has(String(it.about))
    const vector = vectors.get(it.id)
    const aboutOnly = s <= 0 && vector === undefined && aboutHit
    if (s <= 0 && vector === undefined && !(o.allowAboutOnly && aboutOnly)) continue
    // 精确命中始终优先于纯语义概念扩展命中
    const relevance = exactScore > 0
      ? Math.max(exactScore / (1 + exactScore), exactMatched / (q.length || 1), vector ?? 0)
      : semScore > 0
        ? Math.max(Math.min(0.65, semScore / (1.5 + semScore)), vector ?? 0)
        : (vector ?? 0)
    if (relevance < minRelevance) continue
    const importance = 0.6 + 0.8 * (Number(it.importance) || 0.5)
    let score = ((s > 0 ? s : (vector ?? 0)) + (aboutHit ? 0.8 : 0)) * importance * (0.55 + 0.45 * retention(it, now))
    if (o.preferPersonal && isPersonalMemory(it)) score *= 1.4
    const impEff = effectiveImportance(it)
    let recency = recencyOf(it, now, Number(o.recencyHalfLifeDays) || 14, impEff)
    if (impEff >= 0.85) recency = Math.max(recency, 0.3)
    const freq = Math.min(1, Math.log1p(Math.max(0, Number(it.hits) || 0)) / Math.log(11))
    const whyTags = why.sort((x, y) => y[1] - x[1]).slice(0, 3).map((w) => w[0])
      .concat(exactScore === 0 && semScore > 0 ? ['（语义扩展）'] : [])
      .concat(aboutHit ? ['（关于这个人）'] : [], vector !== undefined ? ['（语义相关）'] : [])
    scored.push({ it, score, relevance, impEff, recency, freq, keyword: s, exactScore, semScore, vector, aboutOnly, why: whyTags })
  }
  const minScore = o.minScore ?? (idx.N < 20 ? 0.05 : 0.35)
  const hits = scored.filter((x) => (x.keyword > 0 || (o.allowAboutOnly && x.aboutOnly)) && x.score >= minScore)
  const scaler = (get, floor = 0) => {
    const vs = hits.map(get).filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
    if (!vs.length) return () => floor
    const lo = vs[Math.floor((vs.length - 1) * 0.05)]
    const hi = vs[Math.ceil((vs.length - 1) * 0.95)]
    const span = hi - lo
    return (x) => floor + (1 - floor) * (span > 1e-6 ? Math.max(0, Math.min(1, (x - lo) / span)) : 1)
  }
  const relN = scaler((h) => h.relevance)
  const impN = scaler((h) => h.impEff, 0.5)
  const recN = scaler((h) => h.recency, 0.5)
  const frqN = scaler((h) => h.freq)
  for (const h of scored) {
    const mood = moodBoost(h.it, now)
    let rankScore = 0.5 * relN(h.relevance) + 0.25 * impN(h.impEff) + 0.2 * recN(h.recency) + 0.05 * frqN(h.freq)
    // 给精确匹配加轻微保底权重，避免纯概念扩展压过精确词命中
    if (h.exactScore > 0) rankScore += 0.15
    rankScore *= mood
    if (h.it.kind === 'seen' && !o.allowSeen) rankScore *= 0.35
    const stale = isStaleMemory(h.it, now)
    if (stale) rankScore *= 0.5
    h.rankScore = rankScore
    h.stale = stale
    h.parts = { rel: +relN(h.relevance).toFixed(3), imp: +impN(h.impEff).toFixed(3), rec: +recN(h.recency).toFixed(3), freq: +frqN(h.freq).toFixed(3), mood: +mood.toFixed(3), stale: stale ? 1 : 0 }
  }
  const ftsRank = new Map()
  if (Array.isArray(o.ftsHits)) {
    o.ftsHits.forEach((hit, i) => {
      if (hit?.id && !ftsRank.has(hit.id)) ftsRank.set(hit.id, i + 1)
    })
  }
  if (o.rrf !== false) {
    const ranks = (value) => {
      const sorted = [...hits].sort((a, b) => value(b) - value(a))
      let rank = 0
      return new Map(sorted.map((h, i) => { if (!i || value(h) !== value(sorted[i - 1])) rank = i + 1; return [h, rank] }))
    }
    const keywordRank = ranks((h) => h.keyword)
    const timeRank = ranks((h) => saidTime(h.it) || 0)
    const fused = (h) => 1 / (60 + keywordRank.get(h)) + 1 / (60 + timeRank.get(h)) + (ftsRank.has(h.it.id) ? 1 / (60 + ftsRank.get(h.it.id)) : 0)
    hits.sort((a, b) => Math.round(b.rankScore * 100) - Math.round(a.rankScore * 100) || fused(b) - fused(a) || b.score - a.score)
  } else hits.sort((a, b) => b.rankScore - a.rankScore || b.score - a.score)
  if (vectors.size) {
    const keywordRank = new Map(hits.map((h, i) => [h, i + 1]))
    const have = new Set(hits)
    for (const hit of scored) if (hit.vector !== undefined && !have.has(hit)) hits.push(hit)
    const vectorRank = new Map(hits.filter((h) => h.vector !== undefined).sort((a, b) => b.vector - a.vector).map((h, i) => [h, i + 1]))
    const fused = (h) => (keywordRank.has(h) ? 1 / (60 + keywordRank.get(h)) : 0) + (vectorRank.has(h) ? 1 / (60 + vectorRank.get(h)) : 0)
    hits.sort((a, b) => fused(b) - fused(a) || (b.rankScore || 0) - (a.rankScore || 0) || b.score - a.score)
  }
  const limit = Math.max(0, o.limit ?? 6)
  const sigCap = o.allowSeen ? 3 : 1
  const signatureOf = (it) => {
    const dayOf = (at) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
    if (it.kind === 'seen') return `seen|${it.meta?.platform || ''}|${it.meta?.author || ''}|${dayOf(saidTime(it) || it.at || now)}`
    if (it.kind === 'gist') return `gist|${(it.tags || []).join(',')}|${it.about || ''}`
    return ''
  }
  const bySig = new Map()
  const picked = []
  for (const h of hits) {
    if (picked.length >= limit) break
    const sig = signatureOf(h.it)
    if (sig) {
      const n = bySig.get(sig) || 0
      if (n >= sigCap) continue
      bySig.set(sig, n + 1)
    }
    const near = picked.find((p) => similarity(p.it.text, h.it.text) > 0.82 && !conflicting(p.it.text, h.it.text))
    if (near && (h.rankScore || 0) <= (near.rankScore || 0)) continue
    picked.push(h)
  }
  const selected = picked
  if (o.related !== false) {
    const have = new Set(selected.map((h) => h.it.id))
    for (const hit of [...selected]) for (const id of hit.it.related || []) {
      if (selected.length >= limit) break
      const it = getEligibleById(id)
      if (!it || have.has(id)) continue
      const relevance = hit.relevance * 0.6
      if (relevance < minRelevance) continue
      selected.push({ it, score: hit.score * 0.6, relevance, why: ['（相关的事）'] })
      have.add(id)
    }
  }
  const assocMax = Math.min(ASSOC_RECALL_LIMIT, Math.max(0, Number(o.assocLimit ?? ASSOC_RECALL_LIMIT)))
  const assocMap = o.assocMap && typeof o.assocMap === 'object' ? o.assocMap : null
  const hopsMax = Math.max(0, Math.min(ASSOC_HOPS_MAX, Number.isFinite(Number(o.assocHops)) ? Number(o.assocHops) : ASSOC_HOPS))
  const hopDecay = Math.max(0.1, Math.min(1, Number.isFinite(Number(o.assocHopDecay)) ? Number(o.assocHopDecay) : ASSOC_HOP_DECAY))
  if (o.assoc !== false && assocMax > 0 && hopsMax > 0 && assocMap) {
    const visited = new Set(selected.map((h) => h.it.id))
    let taken = 0
    let frontier = [...selected].sort((a, b) => b.score - a.score).map((h) => ({ it: h.it, score: h.score, hop: 0 }))
    for (let hop = 1; hop <= hopsMax && taken < assocMax && frontier.length; hop += 1) {
      const remainingHops = hopsMax - hop + 1
      const remaining = assocMax - taken
      const quota = hop === hopsMax
        ? remaining
        : Math.max(1, Math.min(remaining - (remainingHops - 1), Math.ceil(remaining / 2)))
      let thisHop = 0
      const next = []
      if (hop === 1) {
        for (const src of frontier) {
          if (thisHop >= quota || taken >= assocMax) break
          const edges = Array.isArray(assocMap[String(src.it.id)]) ? assocMap[String(src.it.id)] : []
          for (const edge of edges) {
            if (thisHop >= quota || taken >= assocMax) break
            const id = Array.isArray(edge) ? String(edge[0]) : String(edge?.id || '')
            const w = Math.max(0, Math.min(1, Number(Array.isArray(edge) ? edge[1] : edge?.w) || 0))
            if (!id || visited.has(id)) continue
            const it = getEligibleById(id)
            if (!it || it.kind === 'gist') continue
            const score = src.score * w * (0.6 + 0.4 * retention(it, now))
            visited.add(id)
            taken++
            thisHop++
            selected.push({ it, score, why: ['（联想）'], assocOf: src.it.id, assocW: w, assocHop: 1 })
            next.push({ it, score, hop })
            break
          }
        }
        for (const src of frontier) {
          if (thisHop >= quota || taken >= assocMax) break
          const edges = Array.isArray(assocMap[String(src.it.id)]) ? assocMap[String(src.it.id)] : []
          for (const edge of edges) {
            if (thisHop >= quota || taken >= assocMax) break
            const id = Array.isArray(edge) ? String(edge[0]) : String(edge?.id || '')
            const w = Math.max(0, Math.min(1, Number(Array.isArray(edge) ? edge[1] : edge?.w) || 0))
            if (!id || visited.has(id)) continue
            const it = getEligibleById(id)
            if (!it || it.kind === 'gist') continue
            const score = src.score * w * (0.6 + 0.4 * retention(it, now))
            visited.add(id)
            taken++
            thisHop++
            selected.push({ it, score, why: ['（联想）'], assocOf: src.it.id, assocW: w, assocHop: 1 })
            next.push({ it, score, hop })
          }
        }
      } else {
        for (const src of frontier) {
          if (thisHop >= quota || taken >= assocMax) break
          const edges = Array.isArray(assocMap[String(src.it.id)]) ? assocMap[String(src.it.id)] : []
          for (const edge of edges) {
            if (thisHop >= quota || taken >= assocMax) break
            const id = Array.isArray(edge) ? String(edge[0]) : String(edge?.id || '')
            const w = Math.max(0, Math.min(1, Number(Array.isArray(edge) ? edge[1] : edge?.w) || 0))
            if (!id || visited.has(id)) continue
            const it = getEligibleById(id)
            if (!it || it.kind === 'gist') continue
            const score = src.score * w * (0.6 + 0.4 * retention(it, now)) * (hop === 1 ? 1 : hopDecay * (hop - 1))
            visited.add(id)
            taken++
            thisHop++
            const hit = { it, score, why: [`（联想${hop > 1 ? '·' + hop + ' 跳' : ''}）`], assocOf: src.it.id, assocW: w, assocHop: hop }
            selected.push(hit)
            next.push({ it, score, hop })
            if (selected.length >= limit + assocMax) break
          }
        }
      }
      frontier = next
      if (selected.length >= limit + assocMax) break
    }
  }
  return selected.map(({ keyword, exactScore, semScore, vector, aboutOnly, ...hit }) => hit)
}

/** 该不该忘掉：自动提炼的按遗忘曲线淡了忘掉（见 retention）；桌宠行为回执只留 3 天。 */
export function shouldForget(m, now = Date.now(), eventExpireDays = 90, retentionBase = RETENTION_BASE) {
  if (m.invalidAt || (validUntilOf(m) && validUntilOf(m) <= now)) return now - (m.invalidAt || m.at || validUntilOf(m)) > 180 * 86400_000
  if (m.followUp) return false
  if (isFactTier(m.tier) || isPermanentTier(m.tier)) return false
  if (m.source === 'pet') return now - (m.at || 0) > 3 * 86400_000
  if (m.source === 'event') return eventExpireDays >= 0 && (Number(m.importance) || 0) < 0.6 && now - (saidTime(m) || 0) > eventExpireDays * 86400_000
  if (m.source !== 'auto') return false
  if ((Number(m.importance) || 0) >= 0.6) return false
  return retention(m, now, retentionBase) < 0.05
}

export const RETENTION_BASE = 20

/** 记得多牢（0~1）：R = e^(-Δt/τ)。 */
export function retention(m, now = Date.now(), base = RETENTION_BASE) {
  const last = Math.max(m.at || 0, m.lastHit || 0)
  const days = Math.max(0, (now - last) / 86400_000)
  const strength = 1 + Math.min(10, Number(m.hitDays) || 0)
  const b = Number.isFinite(Number(base)) && Number(base) > 0 ? Number(base) : RETENTION_BASE
  const tau = b * strength * (0.5 + (Number(m.importance) || 0.5))
  return Math.exp(-days / tau)
}

const TIER_WEIGHT = { 1: 0.1, 2: 0.2, 3: 0.4, 4: 0.65, 5: 0.9, core: 1 }
export function effectiveImportance(m) {
  const base = Math.max(0, Math.min(1, Number(m?.importance) || 0.5))
  const tier = m?.tier == null ? 0 : (TIER_WEIGHT[String(m.tier)] || 0)
  const used = Math.min(1, (Number(m?.hitDays) || 0) / 6)
  const behavior = Math.max(tier, used)
  return Math.max(0, Math.min(1, 0.7 * base + 0.3 * behavior))
}

export function isStaleMemory(m, now = Date.now(), days = 21) {
  if (!m) return false
  if (m.tier === 0 || m.tier === 'core') return false
  if (m.kind === 'seen' || m.kind === 'gist') return false
  if (effectiveImportance(m) >= 0.45) return false
  if ((Number(m.hitDays) || 0) > 1) return false
  const last = Math.max(Number(m.lastHit) || 0, Number(m.saidAt) || 0, Number(m.at) || 0)
  if (!last) return false
  return (now - last) / 86400_000 >= days
}

export function recencyOf(m, now = Date.now(), halfLifeDays = 14, impEff = null) {
  const last = Math.max(Number(m.lastHit) || 0, Number(m.saidAt) || 0, Number(m.at) || 0)
  if (!last) return 0.5
  const half = Math.max(1, Number(halfLifeDays) || 14)
  const imp = impEff == null ? Math.max(0, Math.min(1, Number(m?.importance) || 0.5)) : Math.max(0, Math.min(1, Number(impEff)))
  const halfEff = half * (0.6 + 1.2 * imp)
  const days = Math.max(0, (now - last) / 86400_000)
  return Math.pow(0.5, days / halfEff)
}

let moodCache = { at: 0, valence: 0 }
export function currentValence(now = Date.now()) {
  if (now - moodCache.at < 60_000) return moodCache.valence
  try {
    const m = readJson(dataDir('mood.json'), () => null)
    const d = (m && m.dims) || {}
    const pos = (Number(d.joy) || 0) + 0.6 * (Number(d.trust) || 0) + 0.3 * (Number(d.anticipation) || 0)
    const neg = (Number(d.sadness) || 0) + (Number(d.fear) || 0) + (Number(d.anger) || 0) + 0.6 * (Number(d.disgust) || 0)
    moodCache = { at: now, valence: Math.max(-1, Math.min(1, (pos - neg) / 100)) }
  } catch (error) {
    moodCache = { at: now, valence: 0 }
  }
  return moodCache.valence
}

const POS_TAGS = new Set(['幸福', '开心', '被夸', '被惦记', '高兴', '暖心', '亲密', '甜'])
const NEG_TAGS = new Set(['难受', '被凶', '委屈', '疼', '痛', '病', '吵架', '冷战', '难过', '害怕'])

export function itemTone(it) {
  const raw = Number(it?.tone)
  if (Number.isFinite(raw) && raw) return Math.max(-1, Math.min(1, raw))
  let tone = 0
  for (const t of it?.tags || []) {
    if (POS_TAGS.has(t)) tone += 1
    else if (NEG_TAGS.has(t)) tone -= 1
  }
  return Math.max(-1, Math.min(1, tone))
}

export function moodBoost(it, now = Date.now()) {
  const valence = currentValence(now)
  const tone = itemTone(it)
  if (!tone || !valence) return 1
  const same = valence * tone > 0
  let m = same ? 1 + 0.15 * Math.min(1, Math.abs(valence)) : 1 - 0.10 * Math.min(1, Math.abs(valence))
  if (same && valence < -0.25) m = 1 - 0.10 * Math.min(1, -valence)
  return Math.max(0.85, Math.min(1.15, m))
}

export const relationText = (r) => `${r.subj} ${r.pred} ${r.obj}`
export const relationPair = (r) => [r.subjQq || r.subj, r.objQq || r.obj].sort().join('|')
export const relationHas = (r, qq, names = []) => String(r.subjQq || '') === String(qq) || String(r.objQq || '') === String(qq) || names.includes(r.subj) || names.includes(r.obj)

/** 判断关系边在指定时刻 at 是否生效（支持历史 asOf 回溯）。 */
export function isRelationActiveAt(r, at = Date.now()) {
  if (!r) return false
  const from = Number(r.validFrom ?? r.at) || 0
  const until = r.validUntil != null ? Number(r.validUntil) : (r.invalidAt != null ? Number(r.invalidAt) : null)
  if (from && from > at) return false
  if (until != null && until <= at) return false
  return true
}
