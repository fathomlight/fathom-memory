// 本地向量存储：id → 归一化 float 向量，存成 JSON（base64），内存里缓存解码后的 Float32Array 做点积。
// 每条记一个签名（内容哈希 + 改写时间），用来判断要不要重算；换模型就整库重算。
// 落盘采用临时文件 + 原子 rename，避免写入中途崩溃损坏索引文件。

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

let tmpSeq = 0

const b64 = (f32) => Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString('base64')
const unb64 = (s) => {
  const bytes = Uint8Array.from(Buffer.from(s, 'base64'))
  const usable = Math.floor(bytes.byteLength / 4) * 4
  return new Float32Array(bytes.buffer, 0, usable / 4)
}

export function createVecStore(file, { model = 'bge-small-zh-v1.5-int8' } = {}) {
  let data = { model, dim: 0, items: {}, sigs: {}, updatedAt: 0 }
  const vecCache = new Map()
  let dirty = false

  function rebuildCache() {
    vecCache.clear()
    for (const [id, s] of Object.entries(data.items)) {
      if (typeof s !== 'string' || !s) continue
      try {
        const v = unb64(s)
        if (v.length > 0) vecCache.set(id, v)
      } catch {}
    }
  }

  function load() {
    try {
      if (!existsSync(file)) return
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      // 模型换了（或文件被人手改过）就整库不用，等上层重算
      if (raw && raw.model === model) {
        data = {
          ...data,
          ...raw,
          items: raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items) ? raw.items : {},
          sigs: raw.sigs && typeof raw.sigs === 'object' && !Array.isArray(raw.sigs) ? raw.sigs : {},
        }
        rebuildCache()
      }
    } catch {}
  }

  function save() {
    if (!dirty) return
    const tmp = `${file}.tmp-${process.pid}-${++tmpSeq}`
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(tmp, JSON.stringify({ ...data, updatedAt: Date.now() }), 'utf8')
      renameSync(tmp, file)
      dirty = false
    } catch {
      try { rmSync(tmp, { force: true }) } catch {}
    }
  }

  load()

  return {
    get size() {
      return vecCache.size
    },
    get dim() {
      return data.dim || 0
    },
    has: (id) => vecCache.has(id),
    sigOf: (id) => data.sigs[id] || '',
    /** 只读：库里有向量的 id 列表（给扩展做关联用） */
    ids: () => [...vecCache.keys()],
    /** 只读：取某条的向量（Float32Array 缓存副本），没有就 undefined */
    get: (id) => vecCache.get(id),
    put(id, vec, sig = '') {
      const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec)
      data.items[id] = b64(f32)
      data.sigs[id] = String(sig || '')
      vecCache.set(id, f32)
      data.dim = f32.length
      dirty = true
    },
    keep(ids) {
      const set = new Set(ids)
      let changed = false
      for (const id of Object.keys(data.items)) {
        if (!set.has(id)) {
          delete data.items[id]
          delete data.sigs[id]
          vecCache.delete(id)
          changed = true
        }
      }
      if (changed) dirty = true
      return changed
    },
    clear() {
      data = { model, dim: 0, items: {}, sigs: {}, updatedAt: 0 }
      vecCache.clear()
      dirty = true
    },
    flush: save,
    /** 暴力点积（都已归一化，点积就是余弦），返回 [{ id, sim }] 降序 */
    topK(vec, k = 8, filter) {
      const out = []
      for (const [id, v] of vecCache.entries()) {
        if (filter && !filter(id)) continue
        if (v.length !== vec.length) continue
        let dot = 0
        for (let i = 0; i < v.length; i++) dot += v[i] * vec[i]
        if (Number.isFinite(dot)) out.push({ id, sim: dot })
      }
      out.sort((a, b) => b.sim - a.sim)
      return out.slice(0, Math.max(0, k))
    },
  }
}
