// 索引记忆库：本地 JSON 存储 + 倒排索引（中文按二元字组切词，英文数字按词）+ BM25 打分，
// 再叠加「关于当前说话人」「重要程度」「新近程度」的加权。可选向量检索按意思补充召回。
//
// 记忆来源：她自己调 remember 工具记的、后台从聊天里自动提炼的、主人在面板里手动加的。
// 召回时机：每一轮回复前，用「这一轮对方说的话」（太短就连上一句）检索最相关的几条，作为上下文悄悄告诉她。
//
// 时间：at 是最后改动时间（算遗忘用），saidAt 是这件事在聊天里说出来的时间（给她看的是这个）。
//
// 借鉴的做法：
// - 遗忘曲线（MemoryBank）：记得多牢按「多久没想起 + 被想起过几天 + 重要程度」算，常聊到的忘得慢。
// - 整理时先比对旧记忆（Mem0）：新事实是新增、补充旧的，还是说明旧的过时了。
// - 过时不删（Graphiti）：旧记忆保留成立时间段，问起当时的事才能想起，面板里能恢复。
// - 常驻的人物小档案（Letta 的 memory block）：每个人一小段印象，聊天时一直带着，不靠关键词碰运气。

import { createHash, randomUUID } from 'node:crypto'
import { dataDir, readJson, writeJson } from '../core/store.js'
import { askModel } from '../core/llm.js'
import { clipText } from '../core/text.js'
import { createVectorIndexByMode } from './memory-vector.js'
import { createReranker } from './rerank.js'
import { createMemoryStorage } from './memory-store.js'
import { shouldDeferBackground } from '../core/offpeak.js'
import { selfName, selfNames, isSelfName } from '../persona/personas.js'
import { FACT_TIERS, isFactTier, isPermanentTier, followUpTier, tierDays, factTiers, strongerTier, memoryPlatforms } from './memory-rules.js'
import {
  SEEN_META_LIMITS,
  FOLLOW_UP_DELAYS,
  VIA_NAMES,
  AGREEMENT_RE,
  AGREEMENT_QUERY,
  EVENT_QUERY,
  saidTime,
  validFromOf,
  validUntilOf,
  isCurrent,
  parseFollowUpAt,
  followUpHint,
  parseValidityDate,
  validityText,
  eventText,
  seenMeta,
  pastWindow,
  tokenize,
  similarity,
  conflicting,
  sameFact,
  isPersonalMemory,
  isAgreementMemory,
  agoText,
  whenText,
  parseSaidAt,
  memoryLine,
  parseMemoryCommand,
  looksLikeRuleMemory,
  stripMemoryHints,
  matchesMemoryKeyword,
} from './memory-text.js'
import {
  COMPRESS,
  parseFacts,
  compressionClusters,
  parseAbstract,
  checkAbstractText,
  parseReflection,
  repairTruncatedJson,
  parseExtraction,
  normalizeRelation,
} from './memory-parse.js'
import {
  CONCEPT_GROUPS,
  expandQueryTerms,
} from './memory-synonyms.js'
import {
  RELATED_MIN_SCORE,
  RELATED_LIMIT,
  ASSOC_MIN_SIM,
  ASSOC_LIMIT,
  ASSOC_RECALL_LIMIT,
  ASSOC_HOPS,
  ASSOC_HOPS_MAX,
  ASSOC_HOP_DECAY,
  ASSOC_BUMP,
  ASSOC_BUMP_EVERY,
  TIER_GROW,
  RETENTION_BASE,
  cleanRelated,
  assocSignature,
  cleanAssocMap,
  buildIndex,
  memoryVisible,
  search,
  shouldForget,
  retention,
  effectiveImportance,
  isStaleMemory,
  recencyOf,
  currentValence,
  itemTone,
  moodBoost,
  relationText,
  relationPair,
  relationHas,
  isRelationActiveAt,
} from './memory-scoring.js'
import { createPersonaService } from './memory-persona.js'
import { createCompressionService } from './memory-compress.js'
import { createContextService } from './memory-context.js'
import { createConsolidateService } from './memory-consolidate.js'
import { exportMarkdown as formatMarkdown, exportJsonl as formatJsonl, parseJsonl, collectConflicts } from './memory-portability.js'

export {
  CONCEPT_GROUPS,
  expandQueryTerms,
  RELATED_MIN_SCORE,
  RELATED_LIMIT,
  ASSOC_MIN_SIM,
  ASSOC_LIMIT,
  ASSOC_RECALL_LIMIT,
  ASSOC_HOPS,
  ASSOC_HOPS_MAX,
  ASSOC_HOP_DECAY,
  ASSOC_BUMP,
  ASSOC_BUMP_EVERY,
  TIER_GROW,
  RETENTION_BASE,
  assocSignature,
  cleanAssocMap,
  buildIndex,
  memoryVisible,
  search,
  shouldForget,
  retention,
  effectiveImportance,
  isStaleMemory,
  recencyOf,
  currentValence,
  itemTone,
  moodBoost,
  isRelationActiveAt,
}

export {
  SEEN_META_LIMITS,
  saidTime,
  validFromOf,
  validUntilOf,
  isCurrent,
  parseFollowUpAt,
  followUpHint,
  parseValidityDate,
  validityText,
  eventText,
  pastWindow,
  tokenize,
  similarity,
  conflicting,
  sameFact,
  isPersonalMemory,
  isAgreementMemory,
  agoText,
  whenText,
  parseSaidAt,
  memoryLine,
  parseMemoryCommand,
  looksLikeRuleMemory,
  matchesMemoryKeyword,
  COMPRESS,
  parseReflection,
  parseFacts,
  repairTruncatedJson,
  parseExtraction,
  normalizeRelation,
  compressionClusters,
  parseAbstract,
  checkAbstractText,
}

/** 自己不能变成第三人的档案；无主语字段时也挡住模型补出的「有个叫…的人」。 */
function isSelfFact(fact, cfg) {
  if ([fact.about, fact.aboutName, fact.about_qq].some((name) => isSelfName(name, cfg))) return true
  if (cfg.botQQ && String(fact.about_qq || fact.about || '') === String(cfg.botQQ)) return true
  if (fact.about || fact.aboutName || fact.about_qq) return false
  const text = String(fact.text || '').trim().toLowerCase()
  return selfNames(cfg).some((name) => {
    const n = name.toLowerCase()
    return text.startsWith(n) && /^(?:是|喜欢|讨厌|的(?:人设|外貌|喜好|设定|性格|身份)|自己|本人|[，,:：\s])/.test(text.slice(n.length))
      || text.startsWith(`有个叫 ${n} 的人`) || text.startsWith(`有个叫${n}的人`)
  })
}

const NO_ARRAY = '提炼记忆时模型没有返回 JSON 数组'
const EXTRACT_RETRY_TOKENS = 2400

const followUpChatAllowed = (chatId, cfg) => [cfg.ownerQQ, ...(cfg.speakUp?.allow || [])]
  .some((qq) => qq && chatId === `private:${qq}`)
const followUpPerson = (m, cfg) => Boolean(m.about && String(m.speaker) === String(m.about)
  && m.chatId === `private:${m.about}` && m.scope !== 'group' && !m.kind
  && (m.status || 'fact') === 'fact' && followUpTier(m.tier) && followUpChatAllowed(m.chatId, cfg))

const stamp = (t) => {
  const d = new Date(t)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function createMemoryStore({ dsh, getConfig, hub, log, fetchImpl, setConfig = null }) {
  // 用 ByMode：beta 的 createVectorIndex 只会走在线服务，本地 bge-small 模型完全用不上，
  // 「检索方式 = 本地」时联想就永远是 0 条。ByMode 会在本地模型没就绪时返回 null（降级成关键词）。
  const vector = createVectorIndexByMode({ getConfig, log, fetchImpl })
  const reranker = createReranker({ getConfig, log, fetchImpl })
  // 本机重排是懒加载的：第一次真用时才读 266MB 模型 + 5MB 词表（实测要十几秒）。
  // 启动后空闲里先热一遍，别让开服后第一条召回替它等模型。
  try {
    if (reranker.configured()) setTimeout(() => { reranker.test('预热').catch(() => {}) }, 1500).unref?.()
  } catch (error) { /* 预热失败不影响检索 */ }
  const storage = createMemoryStorage({ log })
  let transaction = null // 一批记忆和流水进度一起落盘，避免中断后重复提炼
  const load = () => transaction ? structuredClone(transaction) : storage.load()
  let pendingTouchItems = new Map()
  let pendingTouchGists = new Map()
  let pendingAssocDirty = false
  let touchFlushTimer = null
  const clearPendingTouches = () => {
    if (touchFlushTimer) { clearTimeout(touchFlushTimer); touchFlushTimer = null }
    pendingTouchItems.clear()
    pendingTouchGists.clear()
    pendingAssocDirty = false
  }
  const flushTouches = () => {
    if (touchFlushTimer) { clearTimeout(touchFlushTimer); touchFlushTimer = null }
    if (!pendingTouchItems.size && !pendingTouchGists.size && !pendingAssocDirty) return
    const items = [...pendingTouchItems.values()]
    const gists = [...pendingTouchGists.values()]
    const assocDirty = pendingAssocDirty
    pendingTouchItems.clear()
    pendingTouchGists.clear()
    pendingAssocDirty = false
    if (transaction) {
      if (assocDirty) transaction.assoc = cleanAssocMap(transaction.assoc, transaction.items)
      return
    }
    const kv = assocDirty ? { assoc: cleanAssocMap(load().assoc, load().items) } : null
    storage.patchItems({ items, gists, kv })
  }
  const scheduleTouchFlush = () => {
    if (touchFlushTimer) return
    touchFlushTimer = setTimeout(flushTouches, 150)
    touchFlushTimer.unref?.()
  }
  const save = (s) => {
    cleanRelated(s.items)
    // 联想边要跟着记忆一起清理（记忆被删/过时后，指向它的边就是脏数据）
    s.assoc = cleanAssocMap(s.assoc, s.items)
    // beta 侧的新逻辑：跟进事项如果已经失效/到期，不该继续挂着
    for (const m of s.items) if (m.followUp && (m.invalidAt || (validUntilOf(m) && validUntilOf(m) <= Date.now()))) delete m.followUp
    if (transaction) transaction = s
    else {
      clearPendingTouches()
      storage.save(s)
    }
    cache = null
  }
  let forgetVersion = 0
  let cache = null // { stamp, idx }
  const index = () => {
    const s = load()
    const cfg = getConfig()
    const gists = cfg.memory.gistEnabled === false ? [] : (s.gists || []).filter((g) => g.kind === 'gist' && safeGistText(g.text, g.chatId))
    const stamp = JSON.stringify([s.items.length, s.items.at(-1)?.id || '', s.rev || 0, gists.length, cfg.memory.gistEnabled !== false, cfg.ownerQQ, cfg.ownerName])
    if (!cache || cache.stamp !== stamp) cache = { stamp, idx: buildIndex([...s.items, ...gists].filter((m) => rememberedItem(m, s))) }
    return cache.idx
  }

  const isOwner = (qq) => Boolean(getConfig().ownerQQ) && String(qq) === String(getConfig().ownerQQ)
  // 不再记住只有画像上的这一个标记；主人即使读到旧脏数据也不会被屏蔽。
  function remembers(qq, state = load()) {
    return !qq || isOwner(qq) || state.profiles?.[String(qq)]?.noMemory !== true
  }
  function rememberedItem(item, state = load()) {
    return remembers(item.about, state) && (!String(item.chatId || '').startsWith('private:') || remembers(String(item.chatId).slice(8), state))
  }
  function rememberedRow(row, state = load()) {
    const interaction = Array.isArray(row.interaction) ? row.interaction : []
    return rememberedItem(row, state) && (row.who === 'bot' ? interaction.every((qq) => remembers(qq, state)) : remembers(row.uid, state))
  }

  // 直接互动只从现有流水读取，画像、活跃时间和消息里的名字都不能冒充互动。
  let historyCache = null
  function socialHistory() {
    const revision = hub?.chatLogRevision?.()
    if (revision !== undefined && historyCache?.revision === revision && historyCache.version === forgetVersion) return historyCache.people
    const people = new Map()
    const ensure = (qq) => {
      if (!people.has(qq)) people.set(qq, { at: 0, groups: new Set(), interactions: 0, lastInteraction: 0 })
      return people.get(qq)
    }
    for (const day of hub?.chatLogDays?.() || []) for (const row of hub?.chatLogOf?.(day) || []) {
      if (!row || row.kind === 'seen' || row.forgottenAt || String(row.text || '').startsWith('【系统')) continue
      const privateId = String(row.chatId || '').startsWith('private:') ? String(row.chatId).slice(8) : ''
      const uid = String(row.uid || privateId || '')
      const at = Number(row.t) || 0
      if (row.who !== 'bot' && uid) {
        const p = ensure(uid)
        p.at = Math.max(p.at, at)
        if (String(row.chatId || '').startsWith('group:')) p.groups.add(String(row.chatId).slice(6))
      }
      const ids = new Set([...(Array.isArray(row.interaction) ? row.interaction.map(String) : []), ...(privateId ? [privateId] : [])])
      for (const qq of ids) {
        if (!/^\d+$/.test(qq)) continue
        const p = ensure(qq)
        p.interactions++
        p.lastInteraction = Math.max(p.lastInteraction, at)
      }
    }
    historyCache = { revision, version: forgetVersion, people }
    return people
  }
  function isAcquainted(qq) {
    const id = String(qq || '')
    return Boolean(id && (isOwner(id) || (getConfig().allow?.private || []).map(String).includes(id) || (getConfig().speakUp?.allow || []).map(String).includes(id) || hub?.isFriend?.(id) || socialHistory().get(id)?.interactions))
  }
  function canProfile(qq) {
    return remembers(qq) && (getConfig().memory.profileOnlyAcquainted === false || isAcquainted(qq))
  }
  const rememberedKey = (key) => !key.startsWith('qq:') || remembers(key.slice(3))
  const profileKey = (key) => !key.startsWith('qq:') || canProfile(key.slice(3))
  function relationPeople(r, state = load()) {
    return [...new Set([r.subjQq, r.objQq, ...Object.entries(state.profiles || {}).filter(([qq, p]) => relationHas(r, qq, [p.name, p.alias].filter(Boolean))).map(([qq]) => qq)].filter(Boolean).map(String))]
  }
  const rememberedRelation = (r, state = load()) => relationPeople(r, state).every((qq) => remembers(qq, state))

  function deletePerson(qq, { keepNoMemory = false } = {}) {
    const id = String(qq || '')
    if (!/^\d+$/.test(id)) return { ok: false, message: 'QQ 号不对' }
    if (isOwner(id)) return { ok: false, message: '不能删除主人' }
    forgetVersion++
    const s = load()
    const names = [s.profiles?.[id]?.name, s.profiles?.[id]?.alias].filter(Boolean)
    const noMemory = keepNoMemory && !remembers(id, s)
    s.items = s.items.filter((m) => String(m.about || '') !== id)
    s.gists = (s.gists || []).filter((g) => String(g.about || '') !== id && g.chatId !== `private:${id}`)
    s.relations = (s.relations || []).filter((r) => !relationHas(r, id, names))
    for (const key of ['profiles', 'shortTerm', 'dirtyProfiles']) delete s[key]?.[id]
    for (const key of ['insights', 'insightNames', 'styles']) delete s[key]?.[`qq:${id}`]
    if (noMemory) { s.profiles ||= {}; s.profiles[id] = { noMemory: true } }
    delete s.gistParts
    shortSwitchDelete(id)
    s.rev = (s.rev || 0) + 1
    save(s) // cleanRelated 同时清除两端悬空引用，跟进随所属事实一起删除。
    const marked = hub?.forgetChatLog?.(id) || 0
    resetContextCaches(id)
    recallLog.length = 0
    flushRecalls(true)
    return { ok: true, message: '已删除这个人的记忆', marked }
  }

  function setNoMemory(qq, enabled, { deleteExisting = false } = {}) {
    const id = String(qq || '')
    if (!/^\d+$/.test(id) || typeof enabled !== 'boolean') return { ok: false, message: 'QQ 号或开关不对' }
    if (isOwner(id)) return { ok: false, message: '不能对主人设置不再记住' }
    forgetVersion++
    const s = load()
    s.profiles ||= {}
    s.profiles[id] = { ...(s.profiles[id] || {}), noMemory: enabled }
    if (enabled) {
      delete s.shortTerm?.[id]
      delete s.dirtyProfiles?.[id]
      for (const m of s.items) if (String(m.about || '') === id) delete m.followUp
    }
    delete s.gistParts
    shortSwitchDelete(id)
    s.rev = (s.rev || 0) + 1
    save(s)
    resetContextCaches(id)
    if (enabled && deleteExisting) {
      const result = deletePerson(id, { keepNoMemory: true })
      if (!result.ok) return result
    }
    return { ok: true, message: enabled ? '以后不再留下这个人的记忆' : '已恢复记住，以后的互动会照常留下记忆' }
  }

  function setFollowUp(item, value, previous = item.followUp, reference = saidTime(item)) {
    if (value === null) { delete item.followUp; return }
    const cfg = getConfig()
    if (value === undefined || !canProfile(item.about) || !cfg.memory.enabled || cfg.memory.followUp === false || !followUpPerson(item, cfg)) return
    const question = typeof value?.question === 'string' ? value.question.trim().slice(0, 120) : ''
    if (!question) return
    item.followUp = previous ? { ...previous, question } : { at: parseFollowUpAt(value.at, reference), tries: 0, question }
  }

  /** 每个人每次只挑最早到期的一件，读取时也检查开关、来源与当前白名单。 */
  function dueFollowUps(qq, now = Date.now()) {
    const cfg = getConfig()
    if (!cfg.memory.enabled || cfg.memory.followUp === false || !canProfile(qq) || dislikes(qq)) return []
    return load().items.filter((m) => String(m.about) === String(qq) && followUpPerson(m, cfg) && isCurrent(m, now)
      && Number.isFinite(m.followUp?.at) && m.followUp.at <= now && Number.isInteger(m.followUp.tries) && m.followUp.tries >= 0 && m.followUp.tries < 3 && typeof m.followUp.question === 'string' && m.followUp.question.trim())
      .sort((a, b) => a.followUp.at - b.followUp.at || a.id.localeCompare(b.id))
  }

  const dueFollowUp = (qq, now = Date.now()) => dueFollowUps(qq, now)[0] || null

  function markFollowUpAsked(id, now = Date.now()) {
    const s = load()
    const m = s.items.find((m) => m.id === id)
    // 在途被取消、忘掉、改期、关闭时，不把旧快照写回来。
    if (!m || !dueFollowUps(m.about, now).some((m) => m.id === id)) return false
    const tries = m.followUp.tries + 1
    if (tries >= 3) delete m.followUp
    else m.followUp = { ...m.followUp, tries, at: now + FOLLOW_UP_DELAYS[tries - 1] * 86400_000 }
    s.rev = (s.rev || 0) + 1
    save(s)
    return true
  }

  /** 审计：谁被谁取代、哪条被合并，写 memory-audit.json（最多留 300 条）。 */
  function audit(op, item, why) {
    try {
      const file = dataDir('memory-audit.json')
      const list = readJson(file, () => [])
      const rows = Array.isArray(list) ? list : []
      rows.unshift({ at: Date.now(), op, id: item?.id || '', text: String(item?.text || '').slice(0, 160), why: String(why || '').slice(0, 160) })
      writeJson(file, rows.slice(0, 300))
    } catch (error) { /* 审计写失败不影响记忆本身 */ }
  }

  // ---- 认知状态（SA2，2026-11-30）----
  // 存下来不等于成立：一条记忆是「听到的」「查到的」「我推的」「不知道」要分开。
  // 枚举对齐 SARSI/IETF 的口径，confidence 按来源给初值（ElephantBroker 的四态证据折算）。
  const EPISTEMIC = new Set(['observed', 'retrieved', 'inferred', 'assumed', 'unknown', 'conflicting'])
  function inferEpistemic({ source, kind, text, speaker }) {
    if (kind === 'seen') return 'observed'
    if (source === 'import') return 'unknown'
    if (source === 'panel' || source === 'said') return 'observed'
    // 她自己写的/工具记的：句子里带推测口吻就记 inferred，否则按观察算
    if (/我觉得|我感觉|可能|大概|估计|应该是|说不定|猜/.test(String(text || ''))) return 'inferred'
    return 'observed'
  }
  function confidenceOf({ source, kind, speaker }) {
    if (source === 'import') return 0.5
    if (kind === 'seen') return 0.7
    if (source === 'panel') return 0.7
    if (source === 'said') return 0.8
    if (source === 'tool') return 0.6
    return 0.6
  }

  function add({ text, about = '', aboutName = '', tags = [], importance = 0.5, source = 'tool', chatId = '', saidAt = 0, speaker = '', status = '', scope = '', tier, validFrom, validUntil, kind, meta, followUp, guard = null, acquaintedOnly = false, epistemic = '', confidence = 0 }) {
    // 调试模式：任何来源都不落盘，只在日志里留痕。
    if (getConfig().debug) {
      log.info(`[调试] 不写记忆：${String(text || '').slice(0, 120)}`)
      return { ok: true, debug: true, message: '调试模式：不写记忆' }
    }
    if (kind === 'seen' && source === 'event') {
      meta = seenMeta(meta)
      about = ''; aboutName = ''; speaker = ''; scope = ''
    }
    // 类型归一：除浏览记录（seen）和长期印象（gist）外的都是事实，别留空
    if (kind !== 'seen' && kind !== 'gist') kind = kind || 'fact'
    if (!rememberedItem({ about, chatId })) return { ok: false, message: '已设置不再记住这个人' }
    if (acquaintedOnly && !canProfile(about)) return { ok: false, message: '还没有和这个人直接互动，暂不建立人物记忆' }
    const t = String(text || (kind === 'seen' ? meta?.title : '') || '').trim().slice(0, 200)
    if (!t) return { ok: false, message: '内容是空的' }
    if (scope === 'group' && (!String(chatId).startsWith('group:') || about)) return { ok: false, message: '群公共记忆必须属于一个群' }
    const s = load()
    const spokenAt = Number(saidAt) || Date.now()
    const start = parseValidityDate(validFrom, spokenAt)
    const from = start ?? spokenAt
    const end = parseValidityDate(validUntil, spokenAt)
    // 去重沿用 sameFact；不把互不重叠的时间段合成现在的事实。
    const dup = s.items.find((m) => isCurrent(m) && (end ?? Infinity) > (validFromOf(m) || 0) && (validUntilOf(m) ?? Infinity) > from && (m.kind || '') === (kind || '') && (kind !== 'seen' || (m.meta?.platform === meta?.platform && m.meta?.id === meta?.id && m.meta?.url === meta?.url && m.meta?.title === meta?.title)) && String(m.about || '') === String(about || '') && (m.scope === 'group') === (scope === 'group') && String(m.chatId || '') === String(chatId || '') && (source !== 'said' || m.source === 'said') && (m.status || 'fact') === (status || 'fact') && sameFact(m.text, t))
    if (dup) {
      if (guard && !guard(dup)) return { ok: false, message: '没有权限修改已有记忆' }
      const replace = t.length >= dup.text.length && (!(speaker && dup.speaker && speaker !== dup.speaker) || t === dup.text)
      dup.text = replace ? t : dup.text
      if (replace && speaker) dup.speaker = String(speaker)
      if (replace && status) dup.status = status
      dup.at = Date.now()
      if (start !== undefined) dup.validFrom = start
      if (end !== undefined) dup.validUntil = end
      // 文本补全后重新检查相关关系，免得留下已经不相干的边。
      for (const other of s.items) if (other.related) other.related = other.related.filter((id) => id !== dup.id)
      delete dup.related
      linkRelated(s, dup)
      dup.importance = Math.max(Number(dup.importance) || 0, Number(importance) || 0)
      // SA2：重复提到不改变「听来的/推的」这个性质，但置信度可以往上取（更可靠的来源复核过）
      if (!dup.epistemic) dup.epistemic = EPISTEMIC.has(epistemic) ? epistemic : inferEpistemic({ source, kind, text: t, speaker })
      dup.confidence = Math.max(Number(dup.confidence) || 0, Number(confidence) > 0 ? Math.min(1, Number(confidence)) : confidenceOf({ source, kind, speaker }))
      // 只有新结果明确给出档位才更新；永久档不能被降级。
      if (isFactTier(tier)) dup.tier = strongerTier(dup.tier, tier, getConfig().memory.tierDays)
      if (followUp === null || followUpPerson({ about, speaker, chatId, scope, kind, status, tier }, getConfig())) setFollowUp(dup, followUp, dup.followUp, spokenAt)
      if (dup.followUp && !followUpPerson(dup, getConfig())) delete dup.followUp
      s.rev = (s.rev || 0) + 1
      save(s)
      return { ok: true, message: '✓', updated: dup.id }
    }
    const item = { id: randomUUID().slice(0, 8), text: t, about: String(about || ''), aboutName: String(aboutName || ''), tags: (tags || []).slice(0, 5), importance: Math.max(0, Math.min(1, Number(importance) || 0.5)), source, chatId, at: Date.now(), saidAt: spokenAt, hits: 0 }
    // SA2：每条记忆带认知状态和置信度（不写进话里，但自检和面板读得到）
    item.epistemic = EPISTEMIC.has(epistemic) ? epistemic : inferEpistemic({ source, kind, text: t, speaker })
    item.confidence = Number(confidence) > 0 ? Math.max(0, Math.min(1, Number(confidence))) : confidenceOf({ source, kind, speaker })
    item.verification = 'unverified'
    if (kind) item.kind = kind
    // ---- 写入闸：新旧说法冲突 ----
    // 同一对象、同一类型，字面相近但互相矛盾（否定词/数字/中间段不同）：旧条目标「被取代」
    // 并指向新条目 id，不删不覆盖，之后问起「当时为什么这么说」还能翻出来。
    if (kind !== 'seen') {
      const conflict = s.items.find((m) => isCurrent(m) && String(m.about || '') === String(about || '')
        && String(m.chatId || '') === String(chatId || '') && (m.kind || '') === (kind || '')
        && similarity(m.text, t) >= 0.45 && conflicting(m.text, t))
      if (conflict && !isPermanentTier(conflict.tier)) {
        conflict.invalidAt = Date.now()
        conflict.supersededBy = item.id
        audit('supersede', conflict, `被新记忆取代：${t.slice(0, 60)}`)
      }
    }
    item.validFrom = from
    if (end !== undefined) item.validUntil = end
    if (kind === 'seen' && source === 'event') { item.kind = 'seen'; item.meta = meta }
    if (speaker && kind !== 'seen') item.speaker = String(speaker)
    if (status) item.status = status
    if (isFactTier(tier)) item.tier = tier
    if (scope === 'group' && String(chatId).startsWith('group:')) item.scope = 'group'
    setFollowUp(item, followUp, undefined, spokenAt)
    s.items.push(item)
    linkRelated(s, item)
    const defaults = { auto: 2000, event: 600, diary: 400 }
    if (Object.hasOwn(defaults, source)) {
      const configured = getConfig().memory.capacity?.[source]
      const limit = Number.isFinite(Number(configured)) && configured != null ? Math.max(0, Math.floor(Number(configured))) : defaults[source]
      const same = s.items.filter((m) => m.source === source).sort((a, b) => (Number(a.importance) || 0) - (Number(b.importance) || 0) || (a.at || 0) - (b.at || 0))
      // 分档事实必须先压缩，容量不足时宁可暂时超出上限。
      const discard = new Set(same.filter((m) => !isFactTier(m.tier) && !isPermanentTier(m.tier)).slice(0, Math.max(0, same.length - limit)))
      if (discard.size) s.items = s.items.filter((m) => !discard.has(m))
    }
    save(s)
    return s.items.includes(item) ? { ok: true, message: '✓', id: item.id } : { ok: false, message: '这个来源的记忆已满' }
  }

  function linkRelated(s, item) {
    if (!isCurrent(item) || item.kind === 'seen' || item.source === 'event' || item.source === 'diary') return
    const candidates = s.items.filter((m) => m.id !== item.id && isCurrent(m) && m.kind !== 'seen' && m.source !== 'event' && m.source !== 'diary' && String(m.about || '') === String(item.about || '') && String(m.chatId || '') === String(item.chatId || '') && (m.scope || '') === (item.scope || '') && (m.status || 'fact') === (item.status || 'fact'))
    for (const { it } of search(buildIndex(candidates), item.text, { about: item.about, limit: RELATED_LIMIT, minScore: RELATED_MIN_SCORE, includeGroup: true, related: false, period: null })) {
      if (sameFact(it.text, item.text) || conflicting(it.text, item.text)) continue
      if ((item.related || []).length >= RELATED_LIMIT) break
      if ((it.related || []).length >= RELATED_LIMIT || item.related?.includes(it.id)) continue
      item.related = [...(item.related || []), it.id]
      it.related = [...(it.related || []), item.id]
    }
  }

  /** 导入旧档案第一步：让模型从一大段文字里挑出值得记的，返回候选（不直接存）。 */
  async function importCandidates(text) {
    const src = String(text || '').trim()
    if (!src) return []
    const chunks = []
    for (let i = 0; i < src.length && chunks.length < 6; i += 5000) chunks.push(src.slice(i, i + 5000))
    const out = []
    for (const part of chunks) {
      const r = await askModel(dsh, {
        module: 'memory',
        cfg: getConfig(),
        system: `你帮一个叫「${selfName(getConfig())}」的聊天角色从旧档案（设定、聊天笔记、以前的记忆文件）里挑出值得长期记住的事：别人的名字/称呼、喜好、身份、约定、重要经历、和她的关系。不要记她自己的人设和外貌（那些在人格里），不要记无关的说明文字。每条一句话、主语写清楚。只输出 JSON 数组，例如 [{"text":"小明喜欢吃辣","about":"小明","importance":0.6}]。`,
        text: part,
        maxTokens: 2500,
        temperature: 0.2,
      })
      const m = String(r).match(/\[[\s\S]*\]/)
      try { for (const x of m ? JSON.parse(m[0]) : []) if (x && x.text && !isSelfFact(x, getConfig())) out.push({ text: String(x.text).slice(0, 200), aboutName: String(x.about || ''), importance: Math.max(0, Math.min(1, Number(x.importance) || 0.5)) }) } catch (error) {}
    }
    // 和已有记忆、彼此之间去重
    const have = load().items
    const uniq = []
    for (const c of out) if (!have.some((m) => sameFact(m.text, c.text)) && !uniq.some((u) => sameFact(u.text, c.text))) uniq.push(c)
    return uniq.slice(0, 80)
  }

  /** 导入旧档案第二步：把勾选的候选存进记忆库。 */
  function importCommit(items) {
    let n = 0
    for (const c of items || []) {
      if (!c || isSelfFact(c, getConfig())) continue
      if (add({ text: c.text, aboutName: c.aboutName || '', importance: c.importance ?? 0.5, source: 'import' }).id) n++
    }
    return n
  }

  /** 她自己做过的事（唱了歌、在空间评论了谁……）：记成「经历」，最近一天的会常驻在上下文里。 */
  function addEvent({ text, about = '', aboutName = '', tags = [], importance = 0.45, kind, meta, saidAt, chatId = '' }) {
    return add({ text, about, aboutName, tags: ['经历', ...tags], importance, source: 'event', kind: kind === 'seen' ? 'seen' : undefined, meta, saidAt, chatId })
  }

  /** 最近 hours 小时里她做过的事（经历 + 空间日记），新的在前。 */
  function recentEvents(hours = 24, limit = 4) {
    const since = Date.now() - hours * 3600_000
    // 整库只读一次：rememberedItem 默认参数会 load()，逐条传进去就是按条数读库
    const state = load()
    return state.items.filter((m) => rememberedItem(m, state) && isCurrent(m) && (m.source === 'event' || m.source === 'diary') && m.at >= since).sort((a, b) => b.at - a.at).slice(0, limit)
  }

  function update(id, patch) {
    const s = load()
    const m = s.items.find((x) => x.id === id)
    if (!m) return { ok: false, message: '没有这条' }
    if (!rememberedItem({ ...m, ...patch })) return { ok: false, message: '已设置不再记住这个人' }
    if (m.scope === 'group' && (patch.about || patch.aboutName)) return { ok: false, message: '群公共记忆不能指定个人' }
    if (m.kind === 'seen' && (patch.about || patch.aboutName)) return { ok: false, message: '看过的内容不能指定个人' }
    if (Object.hasOwn(patch, 'tier') && !isFactTier(patch.tier)) return { ok: false, message: '档位不对' }
    if (Object.hasOwn(patch, 'tier') && m.tier === 'core') return { ok: false, message: '长期印象不使用事实档位' }
    if (Object.hasOwn(patch, 'tier') && (m.kind === 'seen' || m.kind === 'gist')) return { ok: false, message: '这类记忆不使用事实档位' }
    if (Object.hasOwn(patch, 'tier')) m.tier = patch.tier
    // 面板只允许取消，不能绕过提炼的来源和重要程度检查创建跟进。
    if (patch.followUp === null) delete m.followUp
    // 改说法之前，把旧说法留一笔（最多留 3 条），和整理时 revise() 的做法一致。
    // 以前 update() 是直接覆盖，history 永远是空的——「这条当初说的是什么」查不到。
    if (patch.text !== undefined && String(patch.text) !== String(m.text || '')) {
      m.history = [...(m.history || []), { text: m.text, at: saidTime(m) }].slice(-3)
    }
    for (const k of ['text', 'about', 'aboutName', 'tags', 'importance']) if (patch[k] !== undefined) m[k] = patch[k]
    if (m.followUp && !followUpPerson(m, getConfig())) delete m.followUp
    for (const key of ['validFrom', 'validUntil']) if (Object.hasOwn(patch, key)) {
      const value = parseValidityDate(patch[key], saidTime(m))
      if (value === undefined) delete m[key]
      else m[key] = value
    }
    if (patch.text !== undefined || patch.about !== undefined) {
      for (const other of s.items) if (other.related) other.related = other.related.filter((id) => id !== m.id)
      delete m.related
      linkRelated(s, m)
    }
    if (m.about && m.scope !== 'group' && ['text', 'validFrom', 'validUntil'].some((key) => Object.hasOwn(patch, key))) {
      s.dirtyProfiles = { ...(s.dirtyProfiles || {}), [String(m.about)]: true }
      invalidateProfile(s, m.about)
    }
    s.rev = (s.rev || 0) + 1
    save(s)
    return { ok: true, item: m }
  }

  // 事实过时会重建画像，但独立的标签及手动优先权不能随画像一起丢掉。
  function invalidateProfile(s, qq) {
    const id = String(qq)
    const p = s.profiles?.[id]
    if (!p) return
    if (Array.isArray(p.tags) || p.tagsBy || p.noMemory) s.profiles[id] = { tags: p.tags || [], ...(p.tagsBy ? { tagsBy: p.tagsBy } : {}), ...(p.noMemory ? { noMemory: true } : {}) }
    else delete s.profiles[id]
  }

  /** 补充或改正一条旧记忆：换成新说法，旧说法留进 history。 */
  function revise(id, text, importance, saidAt = 0, speaker = '', status = '', tier, validity = {}, followUp) {
    const s = load()
    const m = s.items.find((x) => x.id === id)
    const t = String(text || '').trim().slice(0, 200)
    if (!m || !t) return false
    m.history = [...(m.history || []), { text: m.text, at: saidTime(m) }].slice(-3)
    m.validFrom ??= validFromOf(m)
    m.text = t
    m.at = Date.now()
    m.saidAt = Number(saidAt) || m.at
    for (const key of ['validFrom', 'validUntil']) if (validity[key] !== undefined) m[key] = validity[key]
    for (const other of s.items) if (other.related) other.related = other.related.filter((id) => id !== m.id)
    delete m.related
    linkRelated(s, m)
    if (speaker) m.speaker = speaker
    if (status) m.status = status
    m.importance = Math.max(Number(m.importance) || 0, Number(importance) || 0)
    if (isFactTier(tier)) m.tier = strongerTier(m.tier, tier, getConfig().memory.tierDays)
    setFollowUp(m, followUp)
    if (m.followUp && !followUpPerson(m, getConfig())) delete m.followUp
    if (m.about && m.scope !== 'group') {
      s.dirtyProfiles = { ...(s.dirtyProfiles || {}), [String(m.about)]: true }
      invalidateProfile(s, m.about)
    }
    s.rev = (s.rev || 0) + 1
    save(s)
    return true
  }

  /** 标成过时：不再被想起，但不删（面板里能看到被哪条取代、能恢复）。 */
  function invalidate(id, byId = '', until = Date.now()) {
    const s = load()
    const m = s.items.find((x) => x.id === id)
    if (!m) return false
    m.invalidAt = Date.now()
    m.validUntil = until
    if (m.about && m.scope !== 'group') {
      s.dirtyProfiles = { ...(s.dirtyProfiles || {}), [String(m.about)]: true }
      invalidateProfile(s, m.about)
    }
    if (byId) m.supersededBy = byId
    s.rev = (s.rev || 0) + 1
    save(s)
    return true
  }

  function restore(id) {
    const s = load()
    const m = s.items.find((x) => x.id === id)
    if (!m) return { ok: false, message: '没有这条' }
    delete m.invalidAt
    delete m.validUntil
    delete m.supersededBy
    s.rev = (s.rev || 0) + 1
    save(s)
    return { ok: true }
  }

  function remove(id) {
    const s = load()
    s.items = s.items.filter((m) => m.id !== id)
    s.rev = (s.rev || 0) + 1
    save(s)
    return { ok: true }
  }

  const recallFile = () => dataDir('recall-log.json')
  const RECALL_KEEP = 200
  const recallLog = readJson(recallFile(), () => []) // 最近想起了什么：给面板看，也留着查回归问题
  let recallDirty = false
  let recallFlushTimer = null
  const flushRecalls = (force = false) => {
    if (recallFlushTimer) { clearTimeout(recallFlushTimer); recallFlushTimer = null }
    if (!force && !recallDirty) return
    recallDirty = false
    try { writeJson(recallFile(), recallLog) } catch (error) { log.debug?.('记不下召回日志：', error.message) }
  }
  const saveRecalls = () => {
    recallDirty = true
    if (recallFlushTimer) return
    recallFlushTimer = setTimeout(() => flushRecalls(false), 150)
    recallFlushTimer.unref?.()
  }
  const recordRecall = (entry) => {
    if (entry !== undefined) {
      recallLog.unshift(entry)
      recallLog.length = Math.min(recallLog.length, RECALL_KEEP)
    }
    saveRecalls()
  }
  const flush = () => {
    flushTouches()
    flushRecalls(false)
  }

  /** 行为驱动的升档：被想起来的次数多了、日子久了，importance 慢慢涨，够门槛就升一档。 */
  function growTier(m, cfg) {
    const g = { ...TIER_GROW, ...((cfg ?? getConfig().memory?.tierGrow) || {}) }
    if (g.enabled === false) return
    const now = Date.now()
    const perDay = Math.max(0, Number(g.perDay) || 0)
    // 不能用 `Number(g.cap) || 0.85` —— cap=0 是合法配置（就是「不许自动涨」），
    // 而 0 是假值，会被 || 吞成 0.85，用户把上限调成 0 反而一点用都没有。
    const rawCap = Number(g.cap)
    const cap = Number.isFinite(rawCap) ? Math.max(0, Math.min(1, rawCap)) : 0.85
    // 凑够「被想起的天数」才开始按天涨：一两条偶然想起不该把她记的事推到重要档。
    const earnable = (Number(m.hitDays) || 0) >= (Number(g.minHitDays) || 0)
    if (earnable && perDay > 0) {
      // 老记忆没有 tierSince：**不能拿 at 当起点**，否则一条 3 个月前的记忆今天刚凑够天数，
      // 一次就涨 0.02×90 = 1.8 直接封顶，和「行为驱动、慢慢涨」的设计正好相反。
      // 第一次进入可增长状态时把起点定在现在，之后每次只结算「上次结算到现在」这段。
      const since = Number(m.tierSince) || 0
      if (!since) {
        m.tierSince = now
      } else {
        const days = Math.floor(Math.max(0, (now - since) / 86400_000))
        if (days > 0) {
          m.importance = Math.max(0, Math.min(cap, (Number(m.importance) || 0.5) + perDay * days))
          m.tierSince = since + days * 86400_000
        }
      }
    }
    // 档位有三种形态：
    //   'core' —— 压缩出来的长期印象，**永远不参与升档**（否则会被改写成 tier:3，
    //             compressionClusters 里 `m.tier === 'core'` 的排除就失效，长期印象会被反复压缩）
    //   undefined/null —— **还没分档的普通记忆**，这是合法状态（add() 默认就不设 tier、
    //             容量清理和遗忘曲线也都按「无档位」处理它）。它必须能升档，否则
    //             新用户所有记忆永远停在无档位、记忆加深功能等于没有（实测踩到过）。
    //   0~3 —— 正常档位，参与升档判定
    if (m.tier === 'core') return
    const cur = Number.isInteger(m.tier) ? m.tier : -1
    // 永久档（0）不升不降
    if (cur === 0) return
    const hitDays = Number(m.hitDays) || 0
    const imp = Number(m.importance) || 0
    const t2 = { ...TIER_GROW.tier2, ...(g.tier2 || {}) }
    const t3 = { ...TIER_GROW.tier3, ...(g.tier3 || {}) }
    if (cur < 3 && hitDays >= (Number(t3.hitDays) || 10) && imp >= (Number(t3.imp) || 0.75)) m.tier = 3
    else if (cur < 2 && hitDays >= (Number(t2.hitDays) || 5) && imp >= (Number(t2.imp) || 0.6)) m.tier = 2
  }

  /**
   * 真正交给她看的才算想起过，否则没用上的记忆也会越记越牢。
   * 联想带出来的条目**也算想起**（用户要的就是这个：联想出来的记忆也会加深），
   * 但强度打折：`assocPerHitDay`（默认 2）次联想才折算成「想起来一天」，
   * 而且联想的那次不直接涨 importance —— 只有攒出一天来才走 growTier。
   */
  function touch(hits) {
    if (!hits.length) return
    const s = load()
    const items = new Map((s.items || []).map((x) => [x.id, x]))
    const gists = new Map((s.gists || []).map((x) => [x.id, x]))
    const grow = getConfig().memory?.tierGrow || {}
    // 几次联想折算一天。配 0 或关掉升档就当没有这个机制。
    const assocPerDay = Math.max(1, Math.round(Number(grow.assocPerHitDay) || 2))
    // hitDays 不只是升档门槛，retention() 还拿它算「记多牢」（strength 在 10 就饱和）。
    // 联想也能加 hitDays，等于让常被联想的记忆更抗遗忘——这是「加深」想要的效果，
    // 但要封顶，否则噪声记忆会赖着不走。retention 那边本来就是 min(10, hitDays)，
    // 这里再兜一个绝对值上限，保证联想怎么加都不会把记忆变成永不遗忘。
    const hitDaysCap = 40
    const today = new Date().toDateString()
    /**
     * 记「想起来一天」。同一个自然日只算一次，**只看 lastHitDay**。
     * 不能用 lastHit 判断：它在上一步已经刷成现在了，拿它比日期永远相等。
     * 也不能给老数据做「lastHit 是今天就算过了」的兜底——第一次联想就会把 lastHit 刷成今天，
     * 第二次就会被误判成「今天算过了」，导致 hitDays 永远不涨（踩过这个坑）。
     * 老数据缺 lastHitDay 就当作「今天还没算」，最坏只会多算一天，可以接受。
     */
    const countDay = (m) => {
      if (m.lastHitDay === today) return false
      m.lastHitDay = today
      m.hitDays = Math.min(hitDaysCap, (m.hitDays || 0) + 1)
      return true
    }
    for (const h of hits) {
      const m = (h.it.kind === 'gist' ? gists : items).get(h.it.id)
      if (!m) continue
      m.hits = (m.hits || 0) + 1
      m.lastHit = Date.now()
      if (h.it.kind === 'gist') pendingTouchGists.set(m.id, m)
      else pendingTouchItems.set(m.id, m)
      if (h.assocOf) {
        const seen = Number(m.assocSeen) || 0
        m.assocSeen = Math.min(assocPerDay, seen + 1)
        if (m.assocSeen >= assocPerDay && countDay(m)) {
          m.assocSeen = 0
          growTier(m, grow)
        }
        continue
      }
      // 直接命中：同一自然日只算一天
      countDay(m)
      if (h.it.kind === 'gist') continue
      growTier(m, grow)
    }
    // 关联强化必须限数量：每次召回最多给 ASSOC_RECALL_LIMIT 条边加，而且要同一条边走过 ASSOC_BUMP_EVERY 次才 +ASSOC_BUMP。
    // 不加限制的话，网络一密就全体普涨，importance 也跟着涨。
    const bumped = new Set()
    const map = s.assoc && typeof s.assoc === 'object' ? s.assoc : {}
    let assocChanged = false
    for (const h of hits) {
      const from = String(h.assocOf || '')
      const to = String(h.it.id || '')
      if (!from || !to) continue
      if (bumped.size >= ASSOC_RECALL_LIMIT) break
      const key = from < to ? `${from}|${to}` : `${to}|${from}`
      if (bumped.has(key)) continue
      bumped.add(key)
      // 边是双向存的，两边都要更新，否则下次收拾时会被判成单向引用
      for (const [a, b] of [[from, to], [to, from]]) {
        const list = Array.isArray(map[a]) ? map[a] : null
        if (!list) continue
        const edge = list.find((e) => (Array.isArray(e) ? String(e[0]) : String(e?.id || '')) === b)
        if (!Array.isArray(edge)) continue
        // 计数放在边的第三位，每条边自己数，互不影响
        edge[2] = (Number(edge[2]) || 0) + 1
        if (edge[2] % ASSOC_BUMP_EVERY === 0) edge[1] = Math.min(1, Math.round(((Number(edge[1]) || 0) + ASSOC_BUMP) * 1000) / 1000)
        assocChanged = true
      }
    }
    if (assocChanged) pendingAssocDirty = true
    if (pendingTouchItems.size || pendingTouchGists.size || pendingAssocDirty) {
      if (transaction) flushTouches()
      else scheduleTouchFlush()
    }
  }

  function resolvedRecallCount(memCfg) {
    const raw = memCfg?.recallCount
    if (raw === undefined || raw === null || raw === '') return 6
    const n = Math.round(Number(raw))
    return Number.isFinite(n) && n >= 0 ? n : 6
  }

  function recall(query, { about, limit, where = '', context = '', onlyAbout, preferPersonal, requireAbout, shown = true, groupChatId = '', includeGroup = false, excludeAbout = '', vectorHits, period, asOf, semanticExpand } = {}) {
    // asOf：按「那一天」的视角回忆。不传就是现在。
    // 传了之后，过期/失效的判定、「去年」「上个月」这类相对时间窗，都以它为准。
    const asOfTime = asOf === undefined || asOf === null || asOf === '' ? null : (typeof asOf === 'number' ? asOf : Date.parse(String(asOf)))
    const viewNow = Number.isFinite(asOfTime) && asOfTime > 0 ? asOfTime : null
    const max = limit ?? resolvedRecallCount(getConfig().memory)
    const prefer = (preferPersonal ?? (getConfig().memory?.preferPersonal !== false)) && !EVENT_QUERY.test(String(query || ''))
    const agreementQuery = AGREEMENT_QUERY.test(String(query || ''))
    // 问「约定/说好」时多取一些候选，避免明确的约定被大量日记/事件挤出候选集
    // ⚠️ 给联想留配额：联想条目和直接命中混在一起返回，如果 take 只取 max 条，
    // 直接命中会把名额占满，联想永远进不来（实测：带向量命中时 hop 恒为 0，
    // 不带向量命中时反而偶尔能挤进 1 条——正是「候选越多、联想越看不见」的怪现象）。
    const memCfgNum = getConfig().memory
    const assocQuota = memCfgNum.assoc?.enabled !== false && memCfgNum.vector?.enabled !== false
      ? Math.max(0, Number(memCfgNum.assoc?.recall) || 3) : 0
    const take = prefer ? (agreementQuery ? 500 : Math.max(max, 1) * 4) : max + assocQuota
    const pick = (list) => {
      // 联想条目在 search() 里是追加到末尾的（分数已经被跳数折扣压低），
      // 直接命中可能有几十条，单纯 slice 会把联想全部丢掉（实测 hopDist 有 2+1 条，
      // 但 pick 后一条不剩）。所以分两段取：直接命中取 max 条，联想单独取 assocQuota 条。
      const order = (arr) => {
        if (agreementQuery) {
          const agreements = arr.filter((h) => isAgreementMemory(h.it))
          const personal = arr.filter((h) => isPersonalMemory(h.it) && !isAgreementMemory(h.it))
          const other = arr.filter((h) => !isPersonalMemory(h.it))
          return [...agreements, ...personal, ...other]
        }
        const personal = arr.filter((h) => isPersonalMemory(h.it))
        const other = arr.filter((h) => !isPersonalMemory(h.it))
        return [...personal, ...other]
      }
      const direct = list.filter((h) => !h.assocHop)
      const assoc = list.filter((h) => h.assocHop)
      const head = (prefer ? order(direct) : direct).slice(0, max)
      // 没有直接命中就没有联想起点（联想是从直接命中往外扩散出来的）：
      // recallCount=0 时交付必须为空，否则会出现「一条都没直接想起，却给了 4 条联想」。
      const tail = head.length ? assoc.slice(0, assocQuota) : []
      return [...head, ...tail]
    }
    const id = String(where).split('（')[0]
    const owner = String(getConfig().ownerQQ || '')
    const ownerPrivate = Boolean(owner && id === `private:${owner}`)
    const excluded = [...(Array.isArray(excludeAbout) ? excludeAbout : excludeAbout ? [excludeAbout] : []), ...(!ownerPrivate && /^(private|group):/.test(id) && owner ? [owner] : [])]
    // F1：社交场景（群聊 / 非主人私聊）统一加来源可见性，只保留当前聊天产生的普通记忆；
    // 主人私聊（ownerPrivate）保持可以看全部。where 不是真实聊天 id 的内部调用按主人视角处理（向后兼容）。
    const socialScope = Boolean(id) && /^(private|group):/.test(id) && !ownerPrivate
    // assoc 必须显式传进去：只传 assocLimit/assocHops 的话，用户把「记忆联想」关掉
    // （或向量检索关掉）之后，库里已经建好的边照样会被走一遍——开关形同虚设。
    // 库里存着的 assoc 边是「建过边」的历史，不代表现在还想用。
    const memoryCfg = getConfig().memory
    const assocOn = memoryCfg.assoc?.enabled !== false && memoryCfg.vector?.enabled !== false && memoryCfg.enabled !== false
    // beta 侧新增：minRelevance 门槛、preferPersonal 偏好、显式 period（工具/面板定点查时不再猜时间）
    const options = { minRelevance: getConfig().memory.recallMinRelevance ?? 0, recencyHalfLifeDays: getConfig().memory.recallHalfLifeDays ?? 14, allowSeen: /(看了|刷到|刷了|贴吧|抖音|b站|视频|逛|看什么)/.test(String(query || '')), allowAboutOnly: agreementQuery, preferPersonal: prefer, period: period ?? pastWindow(query, viewNow || Date.now(), memoryCfg.recallTriggers), now: viewNow || undefined, about, onlyAbout, requireAbout, gistChatId: /^(private|group):/.test(id) && (!id.startsWith('group:') || getConfig().memory.groupMemory !== false) ? id : '', ownerScope: !socialScope, scopeChatId: socialScope ? id : '', groupChatId: getConfig().memory.groupMemory !== false && id === groupChatId && id.startsWith('group:') ? id : '', includeGroup: getConfig().memory.groupMemory !== false && includeGroup && ownerPrivate, excludeAbout: excluded, rrf: getConfig().memory.searchRrf !== false, semanticExpand: semanticExpand ?? (memoryCfg.semanticExpand !== false), assoc: assocOn, assocLimit: memoryCfg.assoc?.recall ?? ASSOC_RECALL_LIMIT, assocHops: memoryCfg.assoc?.hops ?? ASSOC_HOPS, assocHopDecay: memoryCfg.assoc?.hopDecay ?? ASSOC_HOP_DECAY, assocMap: assocOn ? (load().assoc || null) : null }
    const idx = index()
    // 大规模库（>=50 条）启用 SQLite FTS5 trigram 召回并经由 RRF 与 BM25 融合。
    const ftsHits = idx.N >= 50 ? storage.searchFts(query, { limit: Math.max(20, max * 4) }) : undefined
    // 查询结束到真正回忆之间，记忆可能刚被改写、忘掉或关闭向量检索。
    const valid = Array.isArray(vectorHits) && vectorHits.length && vector && typeof vector.validIds === 'function' ? new Set(vector.validIds(idx.docs.map((d) => d.it))) : null
    const currentHits = valid ? vectorHits.filter((h) => valid.has(h.id)) : []
    let hits = pick(search(idx, query, { ...options, limit: take, vectorHits: currentHits, ftsHits }))
    // 这一句没想起几条（「嗯嗯」「然后呢」）：用上一句再找找，分数打折
    if (context && hits.length < max) {
      const have = new Set(hits.map((h) => h.it.id))
      for (const h of pick(search(index(), context, { ...options, limit: take, minScore: 0.5 }))) {
        if (hits.length >= max) break
        if (!have.has(h.it.id) && h.relevance * 0.6 >= options.minRelevance) {
          hits.push({ ...h, score: h.score * 0.6, relevance: h.relevance * 0.6, why: [...(h.why || []), '（上一句）'] })
          have.add(h.it.id)
        }
      }
    }
    // rank/parts 一并记下来：以后回看「这条为什么进的前六」不用再靠猜。
    recordRecall({ at: Date.now(), where, query: String(query).slice(0, 120), hits: hits.map((h) => ({ id: h.it.id, text: h.it.text, score: Number(h.score.toFixed(2)), rank: Number((h.rankScore || 0).toFixed(3)), parts: h.parts || null, why: h.why || [] })) })
    if (shown) touch(hits)
    return hits
  }

  /** 工具/面板用：先多取候选，再按配置重排，最后截到调用方要的条数。 */
  async function recallAsync(query, opts = {}) {
    const version = forgetVersion
    const cfg = getConfig().memory
    const limit = Math.max(1, Number(opts.limit) || cfg.recallCount || 6)
    const candidateLimit = cfg.rerank?.enabled ? Math.max(limit, Math.min(50, Number(cfg.rerank.topN) || 20)) : limit
    let hits = recall(query, { ...opts, limit: candidateLimit, shown: false })
    if (cfg.rerank?.enabled) {
      try { hits = await reranker.rank(query, hits) } catch (error) { log.debug('重排失败，保留原顺序：', error.message) }
    }
    if (version !== forgetVersion) return []
    const current = new Set(index().docs.map((d) => d.it.id))
    hits = hits.filter((h) => current.has(h.it.id)).slice(0, limit)
    touch(hits)
    return hits
  }

  /** 只查已同步且文字没变的记忆，查询失败就沿用原来的关键词回忆。 */
  async function vectorHits(query, { respectForget = false } = {}) {
    const q = String(query || '').trim()
    if (!getConfig().memory.enabled || !getConfig().memory.vector?.enabled || !q || (respectForget && parseMemoryCommand(q)?.action === 'forget')) return []
    try {
      // validIds 返回 id 数组（本地版和在线版都是），这里判空用测得的条数，
      // 两种实现都不会再因为「Set 没有 length」而把语义检索整条路径短路掉。
      const ids = vector.validIds(index().docs.map((d) => d.it))
      const total = Array.isArray(ids) ? ids.length : (ids && ids.size) || 0
      if (!total) return []
      const vec = await vector.queryVector(q)
      if (!vec) return []
      // beta 侧改法更好：可见性和相关度统一由 search 判定（不再硬写 0.55 阈值）
      return vector.search(vec, ids, ids.length)
    } catch (error) {
      log.debug?.('向量查询失败，暂时使用关键词检索')
      return []
    }
  }

  // ---------- 向量联想：按意思给记忆建边 ----------
  // 官方的 related 边靠关键词，而且把 event / diary 全排除了（用户数据里一条都没建出来）。
  // 这里用本地向量给**可见性相同**的条目按余弦建边，存成 assoc: [[id, weight, walkCount]]。
  // 建边只花本地算力，不调模型、不发网络请求。
  const ASSOC_MAX_POOL = 900
  let assocRunning = false
  /**
   * 建联想边。纯本地点积，不调模型、不发网络请求。
   * 必须和 related 一样遵守可见性：只在同一个 chatId / about / scope / status 的桶里连边，
   * 否则群友的私事会被拉进主人的私聊。
   * 分桶计算，每算一批让出事件循环，别把聊天卡住。
   */
  async function buildAssoc() {
    if (assocRunning) return { ok: false, message: '正在建边' }
    const cfg = getConfig().memory
    if (!cfg.enabled || !cfg.vector?.enabled) return { ok: false, message: '向量检索没开' }
    if (cfg.assoc?.enabled === false) return { ok: false, message: '联想关着' }
    if (!vector || typeof vector.all !== 'function') return { ok: false, message: '当前向量实现不支持联想' }
    const minSim = Number(cfg.assoc?.minSim) || ASSOC_MIN_SIM
    const perNode = Math.max(1, Math.min(8, Number(cfg.assoc?.limit) || ASSOC_LIMIT))
    const s = load()
    const live = s.items.filter((m) => isCurrent(m) && m.kind !== 'seen' && String(m.text || '').trim())
    let vectors
    try { vectors = vector.all() } catch (error) { return { ok: false, message: error.message } }
    if (!vectors || !vectors.size) return { ok: false, message: '还没有向量' }
    const sig = assocSignature(live, vectors.keys())
    if ((s.assocSig || '') === sig && s.assoc && Object.keys(s.assoc).length) return { ok: true, skipped: true }
    assocRunning = true
    try {
      // 大库保护：只给最近的 ASSOC_MAX_POOL 条建边，按重要性 + 时间挑
      const pool = live
        .filter((m) => vectors.has(String(m.id)))
        .sort((a, b) => (Number(b.importance) || 0) - (Number(a.importance) || 0) || (Number(b.at) || 0) - (Number(a.at) || 0))
        .slice(0, ASSOC_MAX_POOL)
      const buckets = new Map()
      for (const m of pool) {
        const key = JSON.stringify([m.chatId || '', m.about || '', m.scope || '', m.status || 'fact'])
        if (!buckets.has(key)) buckets.set(key, [])
        buckets.get(key).push(m)
      }
      const edges = new Map() // id -> Map(otherId -> weight)
      const put = (a, b, w) => {
        if (!edges.has(a)) edges.set(a, new Map())
        if (!edges.has(b)) edges.set(b, new Map())
        edges.get(a).set(b, Math.max(edges.get(a).get(b) || 0, w))
        edges.get(b).set(a, Math.max(edges.get(b).get(a) || 0, w))
      }
      for (const bucket of buckets.values()) {
        if (bucket.length < 2) continue
        for (let i = 0; i < bucket.length; i += 1) {
          const va = vectors.get(String(bucket[i].id))
          if (!va) continue
          for (let j = i + 1; j < bucket.length; j += 1) {
            const vb = vectors.get(String(bucket[j].id))
            if (!vb || va.length !== vb.length) continue
            let dot = 0
            for (let d = 0; d < va.length; d += 1) dot += va[d] * vb[d]
            if (dot < minSim) continue
            put(String(bucket[i].id), String(bucket[j].id), Math.round(dot * 1000) / 1000)
          }
        }
        // 每算完一个桶让出一次事件循环：大库（900 条一个桶）单桶就要跑 40 万次点积，
        // 一口气算完会把聊天卡住；分批后主线程最长阻塞约几十毫秒。
        await new Promise((r) => setImmediate(r))
      }
      // 每条只留最像的 perNode 条；保留原来的走边计数，重算时不清零
      const next = load()
      const old = next.assoc && typeof next.assoc === 'object' ? next.assoc : {}
      const built = {}
      for (const [id, near] of edges) {
        const walks = new Map((Array.isArray(old[id]) ? old[id] : []).map((e) => [Array.isArray(e) ? String(e[0]) : String(e?.id || ''), Math.max(0, Math.round(Number(Array.isArray(e) ? e[2] : e?.count) || 0))]))
        built[id] = [...near.entries()].sort((a, b) => b[1] - a[1]).slice(0, perNode).map(([other, w]) => [other, w, walks.get(other) || 0])
      }
      const cleaned = cleanAssocMap(built, next.items, perNode)
      const changed = JSON.stringify(old) !== JSON.stringify(cleaned)
      next.assoc = cleaned
      next.assocSig = sig
      next.assocBuiltAt = Date.now()
      if (changed) next.rev = (next.rev || 0) + 1
      save(next)
      const pairs = Object.values(cleaned).reduce((n, list) => n + list.length, 0) / 2
      if (changed) log.debug?.(`[记忆联想] 建好 ${cleaned ? Object.keys(cleaned).length : 0} 个节点、${Math.round(pairs)} 条关联边`)
      return { ok: true, changed, nodes: Object.keys(cleaned).length, pairs: Math.round(pairs) }
    } catch (error) {
      log.debug?.('记忆联想建边失败：' + error.message)
      return { ok: false, message: error.message }
    } finally {
      assocRunning = false
    }
  }

  const {
    personKey,
    personName,
    insightsOf,
    setInsights,
    styleOf,
    setStyle,
    profileOf,
    setProfile,
    personTags,
    dislikes,
    viaOf,
    personaOverview,
    personaGraph,
    personaPerson,
    personaNotes,
    savePersonaPerson,
    personNames,
    visibleRelations,
    putRelation,
    harvestRelations,
    saveRelation,
    deleteRelation,
    lookupPerson,
    lookupChat,
    chats,
    saveChat,
    gists,
    timeline,
    platformStats,
    recommendations,
    deleteGist,
    buildProfile,
  } = createPersonaService({
    dsh,
    getConfig,
    hub,
    log,
    load,
    save,
    list,
    index,
    shortTermOf: (qq) => contextService.shortTermOf(qq),
    socialHistory,
    remembers,
    canProfile,
    rememberedKey,
    profileKey,
    rememberedItem,
    rememberedRow,
    rememberedRelation,
    relationPeople,
    getForgetVersion: () => forgetVersion,
  })


  const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const EXTRACT_LINES = 80 // 每次给模型最多多少行
  const EXTRACT_WINDOW = 240 // 每段流水按聊天分组；完成后才推进整段的行号
  const EXTRACT_LIMIT = 12 // 每次整理最多提炼多少批，剩下的留到下次
  const BAD_BATCH_LIMIT = 3 // 同一批连续几次提炼不出来就跳过，别让它卡住后面的记忆

  const isIdleDone = (progress, i) => (progress?.idle || []).some(([start, end]) => i >= start && i < end)
  function markIdle(progress, indices) {
    const ranges = [...(progress.idle || []), ...indices.map((i) => [i, i + 1])].sort((a, b) => a[0] - b[0])
    const merged = []
    for (const [start, end] of ranges) {
      if (end <= (progress.offset || 0)) continue
      const last = merged.at(-1)
      if (last && start <= last[1]) last[1] = Math.max(last[1], end)
      else merged.push([Math.max(start, progress.offset || 0), end])
    }
    return merged
  }

  function extractionStale(day, indices, version) {
    if (version !== forgetVersion) return true
    const current = hub.chatLogOf(day)
    return indices.some((i) => current[i]?.forgottenAt)
  }

  let batchBlocked = false
  // 这一轮整理要啃多少行流水：预算跟着它走，别让积压的日子把配额吃光。
  let batchBudgetHint = 0
  function takeBatch(kind = 'extract') {
    const s = load()
    const today = dayKey()
    const used = s.extractBatches?.day === today ? s.extractBatches.count : 0
    const gistUsed = s.gistBatches?.day === today ? s.gistBatches.count : 0
    const cfg = getConfig().memory
    // 24 批是按「一天约 1000 行」估的。高峰日或重启补积压时，一天的量远超这个数，
    // 中午就把预算烧光、剩下的流水全推到明天。改成按实际行数折算（每 40 行一批），
    // 封顶三倍；低量日照旧按 base，不白烧模型调用。
    const base = Number(cfg.extractDailyBatches ?? 24)
    const lines = Math.max(batchBudgetHint, (() => {
      try {
        const rows = hub.chatLogOf(dayKey())
        return Array.isArray(rows) ? rows.length : 0
      } catch (error) { return 0 }
    })())
    const budget = Math.min(base * 3, Math.max(base, Math.ceil(lines / 40)))
    if (used >= budget || (kind === 'gist' && gistUsed >= (cfg.gistDailyBatches ?? 6))) {
      batchBlocked = true
      return false
    }
    s.extractBatches = { day: today, count: used + 1 }
    if (kind === 'gist') s.gistBatches = { day: today, count: gistUsed + 1 }
    save(s)
    return true
  }

  const digest = (value) => createHash('sha256').update(JSON.stringify(value) ?? 'null').digest('hex')
  function deleteLogAndProgress(day) {
    hub.deleteChatLog(day)
    if ((hub.chatLogDays?.() || []).includes(day)) return false
    const state = load()
    if (state.processed) delete state.processed[day]
    if (state.gistDone) delete state.gistDone[day]
    if (state.gistParts) delete state.gistParts[day]
    save(state)
    return true
  }
  function chatSignature(rows) {
    const { ownerQQ, ownerName, botQQ } = getConfig()
    return digest({ rows, ownerQQ, ownerName, botQQ, selfName: selfName(getConfig()) })
  }
  function currentChat(day, chatId, signature, version) {
    return getConfig().memory.gistEnabled !== false && version === forgetVersion && chatSignature(hub.chatLogOf(day).filter((l) => l.chatId === chatId)) === signature
  }

  const {
    safeGistText,
    compressChatlog,
    compressOld,
    compressDetails,
  } = createCompressionService({
    dsh,
    getConfig,
    hub,
    log,
    load,
    save,
    add,
    invalidateProfile,
    rememberedItem,
    rememberedRow,
    viaOf,
    takeBatch,
    chatSignature,
    currentChat,
    getForgetVersion: () => forgetVersion,
    digest,
    EXTRACT_LINES,
  })

  const contextService = createContextService({
    dsh, getConfig, hub, log, load, save, add, recentEvents, recall, resolvedRecallCount, touch, index, reranker,
    remembers, rememberedRow, canProfile, personKey, insightsOf, styleOf, profileOf, personTags, personNames,
    visibleRelations, invalidateProfile, recordRecall, recallLog,
    getForgetVersion: () => forgetVersion,
    incForgetVersion: () => { forgetVersion++ },
    dayKey, stamp, isIdleDone, EXTRACT_LIMIT,
    isBusy: () => consolidateService.isBusy(),
  })
  const {
    shortTermFresh, shortTermOf, speakerContextFor, contextFor, recentContextFor,
    shouldAutoRecall, recallHint, recallHintAsync, handleCommand, noteVia, contextVia,
    updateShortTerms, resetCaches: resetContextCaches,
  } = contextService
  const shortSwitchDelete = (id) => resetContextCaches(id)

  const consolidateService = createConsolidateService({
    dsh, getConfig, hub, log, storage, load, save, add, revise, invalidate, index, vector, buildAssoc,
    isSelfFact, followUpChatAllowed, followUpPerson, remembers, rememberedItem, rememberedRow, canProfile,
    profileKey, personKey, insightsOf, setInsights, styleOf, setStyle, personTags, putRelation, harvestRelations,
    buildProfile, shortTermFresh, updateShortTerms, resetContextCaches,
    getForgetVersion: () => forgetVersion,
    setTransaction: (tx) => { transaction = tx },
    clearIndexCache: () => { cache = null },
    takeBatch,
    isBatchBlocked: () => batchBlocked,
    resetBatchBlocked: () => { batchBlocked = false },
    setBatchBudgetHint: (v) => { batchBudgetHint = v },
    deleteLogAndProgress, compressChatlog, compressOld, compressDetails,
    dayKey, stamp, digest, isIdleDone,
    EXTRACT_LINES, EXTRACT_WINDOW, EXTRACT_LIMIT, BAD_BATCH_LIMIT,
  })
  const { consolidate, tick, topicScore } = consolidateService

  function prepare(q, vectorHits) {
    const items = load().items
    // 面板里过时的也列出来（排在后面），能看到被哪条取代、能恢复
    const byId = new Map(items.map((m) => [m.id, m]))
    const assoc = load().assoc && typeof load().assoc === 'object' ? load().assoc : {}
    const withBy = (m) => ({
      ...m,
      validFrom: validFromOf(m),
      ...(validUntilOf(m) ? { validUntil: validUntilOf(m) } : {}),
      validityText: validityText(m),
      displayText: eventText(m),
      tierLabel: m.tier === 'core' ? '长期印象' : FACT_TIERS.find((t) => t.id === m.tier)?.label || '',
      tierDays: tierDays(m.tier, getConfig().memory.tierDays),
      ...(m.supersededBy ? { supersededText: byId.get(m.supersededBy)?.text || '' } : {}),
      relatedItems: (m.related || []).map((id) => byId.get(id)).filter((other) => other && isCurrent(other)).slice(0, RELATED_LIMIT)
        .map((other) => ({ id: other.id, text: other.text, validityText: validityText(other) })),
      assocItems: (Array.isArray(assoc[String(m.id)]) ? assoc[String(m.id)] : [])
        .map((e) => ({ id: Array.isArray(e) ? String(e[0]) : String(e?.id || ''), w: Array.isArray(e) ? Number(e[1]) || 0 : Number(e?.w) || 0 }))
        .map((e) => ({ ...e, other: byId.get(e.id) })).filter((e) => e.other && isCurrent(e.other)).slice(0, ASSOC_LIMIT)
        .map((e) => ({ id: e.id, w: e.w, text: e.other.text, validityText: validityText(e.other) })),
    })
    // 搜索：关键词 + 向量双路（向量命中先过权限/有效性过滤）
    let raw
    if (!q) {
      raw = items.slice().sort((a, b) => (Number(!isCurrent(a)) - Number(!isCurrent(b))) || b.at - a.at)
    } else {
      const idx = index()
      const valid = Array.isArray(vectorHits) && vectorHits.length && vector && typeof vector.validIds === 'function'
        ? new Set(vector.validIds(idx.docs.map((d) => d.it)))
        : null
      const current = valid ? vectorHits.filter((h) => valid.has(h.id)) : []
      raw = search(idx, q, { limit: 100, minScore: 0.01, includeInvalid: true, includeGroup: true, vectorHits: current })
        .map((h) => ({ ...h.it, score: Number(h.score.toFixed(2)) }))
    }
    return { raw, withBy }
  }

  function list(q, vectorHits) {
    const { raw, withBy } = prepare(q, vectorHits)
    return raw.map(withBy)
  }

  /** 面板分页：先排序/搜索，再切片，只给当前页构造派生字段。 */
  function page(q, { limit = 60, offset = 0 } = {}, vectorHits) {
    const { raw, withBy } = prepare(q, vectorHits)
    const start = Math.max(0, Math.trunc(Number(offset) || 0))
    // 上限 1000：面板「翻一翻」一页 300 条，卡在 200 会让「加载更多」永远拿不满
    const take = Math.max(0, Math.min(1000, Math.trunc(Number(limit) || 0)))
    const slice = take ? raw.slice(start, start + take) : raw
    return { items: slice.map(withBy), total: raw.length, hasMore: start + slice.length < raw.length }
  }

  return {
    dueFollowUp, markFollowUpAsked,
    noteVia, contextVia, recallHint, recallHintAsync, handleCommand, vectorHits, shouldAutoRecall,
    rerankStatus: () => ({ configured: reranker.configured(), ...(reranker.settings() || {}) }),
    rerankTest: (text) => reranker.test(text),
    // ⚠️ vector 在本地模型没就绪时是 null（ByMode 会降级回关键词），
    // 这些接口不能直接 vector.xxx(...)，否则面板一点就 500。统一给个明确的空状态。
    vectorStatus: () => (vector && typeof vector.status === 'function' ? vector.status(load().items) : { enabled: false, configured: false, provider: '', model: '', dims: 0, indexed: 0, total: 0, lastError: '向量模型还没就绪（只走关键词检索）' }),
    vectorTest: (text) => (vector && typeof vector.test === 'function' ? vector.test(text) : Promise.reject(new Error('向量模型还没就绪，先配好检索方式再测'))),
    vectorReset: () => (vector && typeof vector.reset === 'function' ? vector.reset() : { ok: true, message: '没有可重置的索引（向量模型还没就绪）' }),
    // beta 侧的过滤条件保留：只同步「这个人还记得的」条目
    vectorSync: () => (vector && typeof vector.sync === 'function' ? vector.sync(load().items.filter((m) => rememberedItem(m)), () => load().items.filter((m) => rememberedItem(m))) : { ok: true, count: 0 }),
    buildAssoc,
    // 只读向量接口，给「记忆中枢 / 星图」这类扩展用（没开向量检索时是 null）
    vector,
    add, addEvent, recentEvents, update, remove, restore, recall, recallAsync, contextFor, recentContextFor, speakerContextFor, consolidate, tick, topicScore, compressDetails, compressOld, importCandidates, importCommit,
    // 一条记忆的来龙去脉：现在的说法、被改过几次、什么时候开始/结束有效。
    // update() 会把旧说法塞进 m.history（最多留 3 条），这里只读不改。
    history: (id) => {
      const m = load().items.find((x) => String(x.id) === String(id || ''))
      if (!m) return null
      return {
        id: m.id,
        text: m.text,
        at: m.at,
        about: m.about || '',
        aboutName: m.aboutName || '',
        chatId: m.chatId || '',
        kind: m.kind || '',
        tier: m.tier,
        importance: m.importance,
        supersededBy: m.supersededBy || null,
        invalidAt: m.invalidAt || null,
        validFrom: validFromOf(m) || null,
        validUntil: validUntilOf(m) || null,
        revisions: (m.history || []).map((h) => ({ ...h })),
      }
    },
    // 长期印象的原文：压缩时源条目标了失效但没删，这里能翻回去看细节。
    // 传 abstract 的 id → 返回被它概括的那几条原话；传被压缩条目的 id → 返回它被并进了哪条印象。
    expand: (id) => {
      const s = load()
      const target = String(id || '')
      const m = s.items.find((x) => String(x.id) === target)
      if (m) {
        if (Array.isArray(m.abstractOf) && m.abstractOf.length) {
          return s.items.filter((x) => m.abstractOf.includes(String(x.id))).map((x) => ({
            id: x.id,
            text: x.text,
            at: x.at,
            about: x.about || '',
            validFrom: validFromOf(x) || null,
            validUntil: validUntilOf(x) || null,
          }))
        }
        const up = m.compressedInto ? s.items.find((x) => String(x.id) === String(m.compressedInto)) : null
        return up ? [{ id: up.id, text: up.text, at: up.at, abstractOf: up.abstractOf || [] }] : null
      }
      const gist = (s.gists || []).find((g) => String(g.id) === target)
      if (gist && Array.isArray(gist.originTexts) && gist.originTexts.length) {
        return gist.originTexts.map((x) => (typeof x === 'string' ? { text: x } : { ...x }))
      }
      return null
    },
    flush,
    close: () => { flushTouches(); flushRecalls(false); storage.close() },
    ftsSearch: (query, opts) => storage.searchFts(query, opts),
    backup: (opts) => { flushTouches(); return storage.backup(opts) },
    exportMarkdown: (opts) => formatMarkdown(load(), opts),
    exportJsonl: (opts) => formatJsonl(load(), opts),
    importJsonl: (text, { dedupe = true } = {}) => {
      const { records, errors } = parseJsonl(text)
      const existing = load()
      const seenIds = new Set((existing.items || []).map((m) => String(m.id)))
      const activeTexts = (existing.items || []).filter((m) => isCurrent(m)).map((m) => m.text)
      let imported = 0
      let skipped = 0
      for (const rec of records) {
        const kind = rec.recordType || 'item'
        if (kind === 'relation') {
          const r = saveRelation(rec)
          if (r?.ok !== false) imported++
          else skipped++
          continue
        }
        if (kind !== 'item' || !rec.text) { skipped++; continue }
        if (dedupe && rec.id && seenIds.has(String(rec.id))) { skipped++; continue }
        if (dedupe && activeTexts.some((t) => sameFact(t, rec.text))) { skipped++; continue }
        const { recordType, id, ...input } = rec
        const r = add({ ...input, source: input.source || 'import' })
        if (r?.ok) {
          imported++
          if (r.id) seenIds.add(String(r.id))
          activeTexts.push(input.text)
        } else skipped++
      }
      return { ok: true, imported, skipped, errors }
    },
    conflicts: (opts) => collectConflicts(load(), opts),
    backups: () => storage.backups(),
    storageStatus: () => storage.status(),
    deletePerson, setNoMemory, remembers, isAcquainted,
    personaOverview, personaGraph, platformStats, recommendations, personaPerson, personaNotes, savePersonaPerson, personTags, dislikes, chats, saveChat, gists, timeline, deleteGist, saveRelation, deleteRelation, lookupPerson, lookupChat,
    profiles: () => { const s = load(); return Object.entries(s.profiles || {}).map(([qq, p]) => ({ qq, ...p })).sort((a, b) => b.at - a.at) },
    setProfile, buildProfile,
    recalls: () => recallLog.slice(),
    styles: () => load().styles || {},
    setStyle: (key, list) => setStyle(key, (list || []).map(String)),
    lastConsolidate: () => load().lastConsolidate || null,
    insights: () => {
      const s = load()
      return Object.entries(s.insights || {}).map(([key, list]) => ({ key, name: (s.insightNames || {})[key] || '', list }))
    },
    setInsights: (key, list) => setInsights(key, list.map((x) => (typeof x === 'string' ? { id: randomUUID().slice(0, 8), text: x, at: Date.now() } : x))),
    list,
    // beta 侧的分页接口（列表和分页共用 prepare，只给当前页构造派生字段）
    page,
    // ── 星图（memory-graph.js）要用的几个接口 ──
    // 星图只管可视化，**读**记忆；除了 setTier（手动点层级）和 touch（点击复习）
    // 之外都不改数据。tier 的值域映射放在 memory-graph.js 里做，这边只认 rc1 的数字档。
    /**
     * 每条记忆的「清晰度参数」：tau（决定遗忘速度）、tier、lastHit。
     * 星图用 tau 算艾宾浩斯亮度，不用我们这边的 retention()，因为它要画的是「星星多久会暗」。
     * 只读，不落盘。
     */
    metaAll: () => {
      const now = Date.now()
      return load().items.filter((m) => isCurrent(m)).map((m) => ({
        id: m.id,
        tier: Number.isInteger(m.tier) ? m.tier : (m.tier === 'core' ? 'core' : undefined),
        // 和 retention() 里的 tau 公式保持一致：20 × (1+min(10,hitDays)) × (0.5+importance)
        tau: 20 * (1 + Math.min(10, Number(m.hitDays) || 0)) * (0.5 + (Number(m.importance) || 0.5)),
        lastHit: Number(m.lastHit) || 0,
        at: Number(m.at) || 0,
        importance: Number(m.importance) || 0.5,
      }))
    },
    /**
     * 过时/归档的记忆（星图上的「归档星云」）。
     * rc1 没有单独的归档表，过时的就是 invalidAt 有值的那些。
     */
    archived: () => load().items.filter((m) => !isCurrent(m)).map((m) => ({
      id: m.id,
      text: m.text,
      about: m.about,
      aboutName: m.aboutName,
      tags: m.tags,
      source: m.source,
      at: m.at,
      importance: m.importance,
      tier: m.tier,
      invalidAt: m.invalidAt,
      hitDays: m.hitDays,
      lastHit: m.lastHit,
    })),
    /**
     * 手动改层级（星图上点「改成长期/重要」）。
     * 只接受 0~3 的整数；'core' 是压缩产物，不许手动改成它，也不许把它改成数字档。
     */
    setTier: (id, tier) => {
      const t = Number(tier)
      if (!Number.isInteger(t) || t < 0 || t > 3) return { ok: false, message: '层级只能是 0~3' }
      const s = load()
      const m = (s.items || []).find((x) => x.id === String(id))
      if (!m || !isCurrent(m)) return { ok: false, message: '找不到这条记忆' }
      if (m.tier === 'core') return { ok: false, message: '长期印象不能被手动改层级' }
      // 手动改档**直接生效**，不走「只升不降」：面板上明确点了「临时」就应该是临时。
      // （add/update 里的 Math.max 是防自动流程把档位降下去，不能套到用户手动操作上。）
      m.tier = t
      // 改档后重置升档起点：新档位从今天重新累计，否则会拿旧 tierSince 直接涨满
      if (t > 0) m.tierSince = Date.now()
      else delete m.tierSince
      save(s)
      return { ok: true, message: '已改为' + ({ 0: '永久', 1: '临时', 2: '长期', 3: '重要' })[t] + '记忆' }
    },
    /**
     * 开关「自动回忆」。rc1 没有独立的 autoRecall 布尔，控制它是 recallMode：
     *   'always'  = 每轮都查（相当于开）
     *   'trigger' = 提到过去时才查（相当于关）
     * 星图面板上那个总开关映射到这里，不去造第二个开关，免得多出个互相打架的配置。
     * 必须走宿主注入的 setConfig（它会同时更新内存里的 cfg 和落盘）；
     * 直接改 getConfig() 的返回值是无效的——那是宿主的对象，改完下轮读到的还是旧的。
     */
    setAutoRecall: (on) => {
      if (typeof setConfig !== 'function') return { ok: false, message: '当前环境不支持改配置' }
      setConfig((cfg) => {
        if (!cfg.memory) cfg.memory = {}
        cfg.memory.recallMode = on ? 'always' : 'trigger'
        return cfg
      })
      return { ok: true, message: on ? '自动回忆已打开（每轮都查）' : '自动回忆已关（只在提到过去时查）' }
    },
    // 星图点「还记得」时用：整理一份命中，让她真的复习一次（会涨 hitDays / 刷新 lastHit）
    touch,
    stats: () => {
      const state = load()
      const items = state.items
      const live = items.filter((m) => isCurrent(m))
      // beta 侧的 factTiers（面板要显示档位天数）
      const factTierList = factTiers(getConfig().memory.tierDays)
      const assoc = state.assoc && typeof state.assoc === 'object' ? state.assoc : {}
      // 联想边在面板上要能看见：条数和建边时间，避免「开了但没生效」这种静默状态
      const assocEdges = Object.values(assoc).reduce((n, list) => n + (Array.isArray(list) ? list.length : 0), 0)
      // beta 这一版的向量实现是 memory-vector.js（provider 可配）。
      // 注意两个字段含义不同，别混：
      //   vector     = 已同步进索引的条数（关掉检索后也照样显示，方便判断「同步过没有」）
      //   vectorReady = 现在能不能真的用
      // 判断就绪要看"哪个实现"：本地实现有 ready()（模型装好了没有），
      // 在线实现看 status().configured（地址和模型填了没有）。
      // 只用 configured 会让本地模式永远显示「没就绪」（它在 status() 里恒为 false）。
      let vcount = 0
      try { vcount = vector && typeof vector.count === 'function' ? vector.count(items) : 0 } catch (error) { vcount = 0 }
      let vstat = null
      try { vstat = vector && typeof vector.status === 'function' ? vector.status(items) : null } catch (error) { vstat = null }
      const vecCfg = getConfig().memory?.vector || {}
      const vecMode = String(vecCfg.mode || (vecCfg.baseUrl ? 'remote' : 'local'))
      let vecReady = false
      if (vector) {
        if (typeof vector.ready === 'function') {
          try { vecReady = Boolean(vector.ready()) } catch (error) { vecReady = false }
        } else {
          vecReady = Boolean(vstat && vstat.configured)
        }
      }
      // 模型下载状态：本地实现才有 modelStatus()（能显示「正在下载 / 下载失败」）
      const vmodel = (vector && typeof vector.modelStatus === 'function') ? vector.modelStatus() : null
      // vectorLocal：明确告诉面板「记忆联想现在能不能生效」。
      // 向量没就绪时它原本什么都不显示，用户只会以为「开关打开了却没反应」。
      return { factTiers: factTierList, count: live.length, auto: live.filter((m) => m.source === 'auto').length, events: live.filter((m) => m.source === 'event').length, outdated: items.length - live.length, vector: vcount, vectorReady: vecReady, vectorMode: vecMode, vectorModel: vmodel || (vstat ? { present: vecReady, running: false, error: String(vstat.lastError || '') } : null), vectorLocal: { wanted: vecCfg.enabled !== false && vecMode === 'local', ready: vecReady, enabled: vecCfg.enabled !== false }, assoc: Math.round(assocEdges / 2), assocAt: state.assocBuiltAt || 0, tierSince: live.filter((m) => m.tierSince).length }
    },
  }
}
