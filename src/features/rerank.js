// 检索精排：只对已经通过权限/范围过滤的候选做 query-document 打分。
// 两种模式：
//   1. local：本机 bge-reranker-base（XLM-R，int8 ONNX，models-rerank/ 下），
//      自带 SentencePiece 分词（vocab_sp.txt 由词表导出），走 onnxruntime-node，不联网、不花钱
//   2. remote：OpenAI 兼容的 POST {baseUrl}/rerank（硅基 BAAI/bge-reranker-v2-m3）
// 没有本机模型、也没配在线模型时自动退回原顺序；任何一步失败都回退原顺序，绝不影响回复。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { dataDir } from '../core/store.js'

const require = createRequire(import.meta.url)
const DEFAULT_BASE = 'https://api.siliconflow.cn/v1'
const DEFAULT_MODEL = 'BAAI/bge-reranker-v2-m3'
export const LOCAL_MODEL = 'bge-reranker-base-int8'

// XLM-R 特殊位
const BOS = 0
const EOS = 2
const UNK = 3
const MAX_PIECE = 16

function clamp(n, min, max, fallback) {
  const v = Number(n)
  return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback
}

function logWarn(log, message) {
  if (!log) return
  if (typeof log.warn === 'function') log.warn(message)
  else if (typeof log === 'function') log('warn', message)
}

/** 本机精排模型：数据目录 models-rerank/（model_quantized.onnx + vocab_sp.txt）。 */
function localAssets() {
  try {
    const dir = dataDir('models-rerank')
    if (existsSync(join(dir, 'model_quantized.onnx')) && existsSync(join(dir, 'vocab_sp.txt'))) return dir
  } catch (error) { /* 取不到数据目录就当作没有本机模型 */ }
  return null
}

/** SentencePiece（unigram）分词的精简版：最长匹配，中文足够用。 */
function createSpTokenizer(vocabPath) {
  const ids = new Map()
  const scores = new Map()
  const rows = []
  for (const line of readFileSync(vocabPath, 'utf8').split('\n')) {
    if (!line) continue
    const at = line.lastIndexOf('\t')
    if (at <= 0) continue
    rows.push([line.slice(0, at), Number(line.slice(at + 1)) || 0])
  }
  rows.forEach(([tok, score], i) => {
    ids.set(tok, i)
    scores.set(tok, score)
  })

  function normalize(text) {
    let out = ''
    for (const ch of String(text ?? '').normalize('NFKC')) {
      const c = ch.toLowerCase()
      if (/\s/.test(c)) out += ' '
      else out += c
    }
    return out.replace(/\s+/g, ' ').trim()
  }

  /** 返回 token id 数组（不含 <s>/</s>）。space → ▁，开头补 ▁。 */
  function encode(text) {
    let s = normalize(text).replace(/ /g, '▁')
    if (!s.startsWith('▁')) s = '▁' + s
    const out = []
    let i = 0
    while (i < s.length) {
      let hit = ''
      let hitId = -1
      const maxLen = Math.min(MAX_PIECE, s.length - i)
      for (let len = maxLen; len >= 1; len--) {
        const piece = s.slice(i, i + len)
        if (ids.has(piece)) {
          hit = piece
          hitId = ids.get(piece)
          break
        }
      }
      if (hitId < 0) {
        out.push(UNK)
        i += 1
      } else {
        out.push(hitId)
        i += hit.length
      }
      if (out.length >= 480) break
    }
    return out
  }

  return { encode, score: (tok) => scores.get(tok) || 0 }
}

/**
 * 本机 cross-encoder：把 (query, doc) 拼成 XLM-R 的一对输入喂给模型，取 logits 过 sigmoid。
 * 懒加载：第一次真正重排才读模型；onnxruntime 缺失或模型坏了只记错误、上层回退。
 */
function createLocalScorer(dir, log) {
  let tokenizer = null
  let session = null
  let loading = null
  let failed = ''
  let probed = false

  function probe() {
    if (probed) return failed
    probed = true
    try {
      require('onnxruntime-node')
    } catch (error) {
      failed = '本机重排运行时没装好：' + error.message
    }
    return failed
  }

  function tokenizerOf() {
    if (tokenizer) return tokenizer
    tokenizer = createSpTokenizer(join(dir, 'vocab_sp.txt'))
    return tokenizer
  }

  async function load() {
    if (session) return session
    if (failed) throw new Error(failed)
    if (probe()) throw new Error(failed)
    if (!loading) {
      loading = (async () => {
        const ort = require('onnxruntime-node')
        session = await ort.InferenceSession.create(join(dir, 'model_quantized.onnx'), {
          intraOpNumThreads: 2,
          graphOptimizationLevel: 'all',
        })
        session._ort = ort
        return session
      })()
    }
    return loading
  }

  /** 一对 (query, doc) 的分数：logits → sigmoid → 0~1。 */
  async function score(query, doc, maxLen = 512) {
    const s = await load()
    const ort = s._ort
    const tok = tokenizerOf()
    const q = tok.encode(String(query || ''))
    const d = tok.encode(String(doc || ''))
    const room = maxLen - 4 // <s> q </s></s> d </s>
    const qs = q.slice(0, Math.min(q.length, Math.max(1, Math.floor(room / 2))))
    const ds = d.slice(0, Math.max(1, room - qs.length))
    const ids = [BOS, ...qs, EOS, EOS, ...ds, EOS]
    const big = (arr) => new ort.Tensor('int64', BigInt64Array.from(arr, (v) => BigInt(v)), [1, arr.length])
    const out = await s.run({ input_ids: big(ids), attention_mask: big(ids.map(() => 1)) })
    const first = out[Object.keys(out)[0]]
    const logit = Number(first.data[0]) || 0
    return 1 / (1 + Math.exp(-logit))
  }

  return {
    model: LOCAL_MODEL,
    ready: () => !probe(),
    get error() { return failed },
    score,
  }
}

export function createReranker({ getConfig, log, fetchImpl = globalThis.fetch }) {
  let assets = localAssets()
  let local = assets ? createLocalScorer(assets, log) : null

  function ensureLocal() {
    if (local) return local
    const dir = localAssets()
    if (!dir) return null
    assets = dir
    local = createLocalScorer(assets, log)
    return local
  }

  function settings() {
    const memory = getConfig().memory || {}
    const c = memory.rerank
    if (!c || !c.enabled) return null
    const vector = memory.vector || {}
    const providerChoice = String(c.provider || '').toLowerCase()
    const hasRemote = String(c.baseUrl || vector.baseUrl || '').trim()
    const topN = Math.round(clamp(c.topN, 2, 50, 16))
    const timeoutMs = Math.round(clamp(c.timeoutMs, 500, 10_000, 2500))
    const localScorer = ensureLocal()
    // 本机模型在、又没明确写在线地址 → 走本地；provider=remote 才强行走远程
    if (localScorer && (providerChoice === 'local' || (!hasRemote && providerChoice !== 'remote'))) {
      return { mode: 'local', model: LOCAL_MODEL, topN, timeoutMs }
    }
    const baseUrl = String(c.baseUrl || vector.baseUrl || DEFAULT_BASE).trim().replace(/\/+$/, '').replace(/\/embeddings\/?$/i, '').replace(/\/rerank\/?$/i, '')
    const model = String(c.model || DEFAULT_MODEL).trim()
    const apiKey = String(c.apiKey || vector.apiKey || '').trim()
    if (!baseUrl || !model) return null
    try {
      const u = new URL(baseUrl)
      if (!['http:', 'https:'].includes(u.protocol)) return null
    } catch (error) { return null }
    return { mode: 'remote', baseUrl, model, apiKey, topN, timeoutMs }
  }

  function configured() {
    return Boolean(settings())
  }

  async function rankLocal(c, query, hits) {
    const candidates = hits.slice(0, c.topN)
    const scored = []
    for (let i = 0; i < candidates.length; i++) {
      const text = String(candidates[i]?.it?.text || '').slice(0, 1200)
      if (!text) continue
      scored.push({ ...candidates[i], rerankScore: await local.score(query, text), rerankAt: i })
    }
    if (scored.length < 2) return hits
    scored.sort((a, b) => b.rerankScore - a.rerankScore || a.rerankAt - b.rerankAt)
    return scored
  }

  async function rank(query, hits) {
    const c = settings()
    if (!c || !Array.isArray(hits) || hits.length < 2) return hits
    if (c.mode === 'local') {
      try {
        return await rankLocal(c, query, hits)
      } catch (error) {
        logWarn(log, `[memory] 本机重排失败，按原顺序：${error.message}`)
        return hits
      }
    }
    try {
      const candidates = hits.slice(0, c.topN)
      const documents = candidates.map((h) => String(h?.it?.text || '').slice(0, 1200))
      const usable = documents.map((d, i) => ({ d, i })).filter((x) => x.d)
      if (usable.length < 2) return hits
      const headers = { 'content-type': 'application/json' }
      if (c.apiKey) headers.authorization = `Bearer ${c.apiKey}`
      const r = await fetchImpl(`${c.baseUrl}/rerank`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: c.model,
          query: String(query || '').slice(0, 1200),
          documents: usable.map((x) => x.d),
          top_n: usable.length,
          return_documents: false,
        }),
        signal: AbortSignal.timeout(c.timeoutMs),
        redirect: 'error',
      })
      const raw = await r.text()
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      let json
      try { json = JSON.parse(raw) } catch (error) { throw new Error('重排服务返回的不是 JSON') }
      const rows = Array.isArray(json?.results) ? json.results : []
      if (!rows.length) return hits
      const scored = []
      const seen = new Set()
      for (const row of rows) {
        const at = Number(row?.index)
        const original = usable[at]
        if (!original || seen.has(original.i)) continue
        const score = Number(row?.relevance_score)
        if (!Number.isFinite(score)) continue
        seen.add(original.i)
        scored.push({ ...candidates[original.i], rerankScore: score, rerankAt: original.i })
      }
      if (scored.length < 2) return hits
      // 分数相同保持原顺序（稳定排序靠原始下标）
      scored.sort((a, b) => b.rerankScore - a.rerankScore || a.rerankAt - b.rerankAt)
      return scored
    } catch (error) {
      logWarn(log, `[memory] 远程重排失败，按原顺序：${error.message}`)
      return hits
    }
  }

  async function test(text = '主人喜欢吃什么') {
    const c = settings()
    if (!c) throw new Error('没开启重排（Reranker）')
    const docs = ['主人喜欢吃白米饭', '主人养了一只猫', '今天天气很好']
    if (c.mode === 'local') {
      const t0 = Date.now()
      const scores = []
      for (const d of docs) scores.push({ text: d, score: await local.score(text, d) })
      scores.sort((a, b) => b.score - a.score)
      return { mode: 'local', model: LOCAL_MODEL, top: docs.indexOf(scores[0].text), score: scores[0].score, ms: Date.now() - t0 }
    }
    const r = await fetchImpl(`${c.baseUrl}/rerank`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {}) },
      body: JSON.stringify({ model: c.model, query: String(text || '测试'), documents: docs, top_n: docs.length, return_documents: false }),
      signal: AbortSignal.timeout(c.timeoutMs),
      redirect: 'error',
    })
    const raw = await r.text()
    if (!r.ok) throw new Error(`HTTP ${r.status}：${raw.slice(0, 120)}`)
    let json
    try { json = JSON.parse(raw) } catch (error) { throw new Error('重排服务返回的不是 JSON') }
    const rows = Array.isArray(json?.results) ? json.results : []
    if (!rows.length) throw new Error('没返回排序结果')
    return { mode: 'remote', model: c.model, top: rows[0]?.index ?? -1, score: Number(rows[0]?.relevance_score) || 0 }
  }

  return {
    settings,
    configured,
    rank,
    test,
    mode: () => settings()?.mode || 'off',
    localReady: () => Boolean(local && local.ready()),
    localError: () => (local ? local.error : ''),
  }
}
