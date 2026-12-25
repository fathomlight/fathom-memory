import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function withTempDataDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'fathom-v4-'))
  const prev = process.env.FATHOM_MEMORY_DATA_DIR
  process.env.FATHOM_MEMORY_DATA_DIR = dir
  const cleanup = () => {
    if (prev === undefined) delete process.env.FATHOM_MEMORY_DATA_DIR
    else process.env.FATHOM_MEMORY_DATA_DIR = prev
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  try {
    const out = fn(dir)
    if (out && typeof out.then === 'function') return out.finally(cleanup)
    cleanup()
    return out
  } catch (err) {
    cleanup()
    throw err
  }
}

describe('fathom-memory v0.4.0 性能、向量环境与可迁移性测试', () => {
  it('倒排索引 postings 与全扫结果一致（精确/语义/related/2跳assoc/allowAboutOnly/vectorHits/asOf）', async () => {
    const { buildIndex, search } = await import('../src/features/memory-scoring.js')
    const { tokenize } = await import('../src/features/memory-text.js')
    const now = Date.parse('2026-12-01T12:00:00+08:00')
    const items = [
      { id: 'a', text: '主人早上喝冰美式，用 Node22 写脚本', about: '10001', aboutName: '主人', chatId: 'private:10001', importance: 0.8, at: now, saidAt: now, related: ['c'] },
      { id: 'b', text: '主人对芒果过敏，甜品要避开', about: '10001', aboutName: '主人', chatId: 'private:10001', importance: 0.9, at: now, saidAt: now },
      { id: 'c', text: '主人买了一套咖啡手冲器具', about: '10001', aboutName: '主人', chatId: 'private:10001', importance: 0.7, at: now, saidAt: now },
      { id: 'd', text: '主人周末打算去书店看历史书', about: '10001', aboutName: '主人', chatId: 'private:10001', importance: 0.6, at: now, saidAt: now },
      { id: 'e', text: '主人去年五月住在杭州西湖边', about: '10001', aboutName: '主人', chatId: 'private:10001', importance: 0.8, at: now, saidAt: Date.parse('2025-05-01T10:00:00+08:00'), validFrom: Date.parse('2025-05-01T00:00:00+08:00'), validUntil: Date.parse('2026-01-01T00:00:00+08:00'), invalidAt: Date.parse('2026-01-01T00:00:00+08:00') },
    ]
    // Mixed alphanumeric tokenization
    const nodeToks = tokenize('Node22 开发')
    assert.ok(nodeToks.includes('node22'))
    assert.ok(nodeToks.includes('node'))
    assert.ok(nodeToks.includes('22'))

    const idx = buildIndex(items)
    assert.ok(idx.postings instanceof Map)
    assert.ok(idx.byId instanceof Map)
    assert.ok(idx.byAbout instanceof Map)

    const scanOnlyIdx = { docs: idx.docs, df: idx.df, avgLen: idx.avgLen, N: idx.N }
    const assocMap = {
      a: [['b', 0.9, 1]],
      b: [['a', 0.9, 1], ['d', 0.8, 1]],
      d: [['b', 0.8, 1]],
    }

    const runBoth = (q, opts) => [
      search(idx, q, opts).map((h) => h.it.id),
      search(scanOnlyIdx, q, opts).map((h) => h.it.id),
    ]

    // Exact + related + 2-hop assoc
    let [fast, full] = runBoth('冰美式 Node 22', { now, limit: 3, assoc: true, assocMap, assocHops: 2, assocLimit: 3 })
    assert.deepEqual(fast, full)
    assert.ok(fast.includes('a'))
    assert.ok(fast.includes('c')) // via related
    assert.ok(fast.includes('b')) // via 1-hop assoc

    // Semantic expansion
    ;[fast, full] = runBoth('点甜品要避开什么禁忌', { now, limit: 3 })
    assert.deepEqual(fast, full)
    assert.equal(fast[0], 'b')

    // allowAboutOnly
    ;[fast, full] = runBoth('无关随机词xyz', { now, about: '10001', allowAboutOnly: true, limit: 4 })
    assert.deepEqual(fast, full)
    assert.ok(fast.length > 0)

    // vectorHits
    ;[fast, full] = runBoth('完全无关查询', { now, limit: 3, vectorHits: [{ id: 'd', similarity: 0.91 }] })
    assert.deepEqual(fast, full)
    assert.equal(fast[0], 'd')

    // asOf / period historical lookup
    ;[fast, full] = runBoth('去年住在哪里', { now, limit: 3 })
    assert.deepEqual(fast, full)
    assert.ok(fast.includes('e'))
  })

  it('SQLite 持久化连接、增量 patchItems 与 debounced touch 跨重启不丢数据', () => withTempDataDir(async (dir) => {
    const { createMemoryStorage } = await import('../src/features/memory-store.js')
    const { createMemoryStore } = await import('../src/features/memory.js')

    const storage = createMemoryStorage({ directory: () => dir, log: { warn() {} } })
    storage.save({
      items: [
        { id: 'm1', text: '主人喜欢清淡饮食', about: '10001', hits: 0, at: 1000 },
        { id: 'm2', text: '主人家里养了三花猫年糕', about: '10001', hits: 0, at: 2000 },
      ],
      rev: 1,
    })
    storage.patchItems({ items: [{ id: 'm1', text: '主人喜欢清淡饮食和温水', about: '10001', hits: 5, at: 1500 }] })
    storage.close()

    const reopened = createMemoryStorage({ directory: () => dir, log: { warn() {} } })
    const loaded = reopened.load()
    const m1 = loaded.items.find((x) => x.id === 'm1')
    assert.equal(m1.hits, 5)
    assert.equal(m1.text, '主人喜欢清淡饮食和温水')
    assert.ok(reopened.searchFts('清淡饮食和温水').some((r) => r.id === 'm1'))
    reopened.close()

    // Coalesced touch persistence through store.flush() + store.close()
    const cfg = { ownerQQ: '10001', botQQ: '10002', memory: { enabled: true } }
    const s1 = createMemoryStore({ dsh: {}, getConfig: () => cfg, hub: {}, log: { info() {}, warn() {}, debug() {} } })
    s1.recall('三花猫')
    s1.flush()
    s1.close()

    const s2 = createMemoryStore({ dsh: {}, getConfig: () => cfg, hub: {}, log: { info() {}, warn() {}, debug() {} } })
    const item = s2.list('').find((x) => x.id === 'm2')
    assert.equal(item.hits, 1)
    s2.close()
  }))

  it('resolveVectorEnv 自动识别自定义端点 / Ollama / OpenAI / SiliconFlow', async () => {
    const { resolveVectorEnv } = await import('../src/features/memory-vector-env.js')
    assert.equal(resolveVectorEnv({}), null)

    const custom = resolveVectorEnv({
      FATHOM_EMBED_URL: 'http://localhost:8000/v1/embeddings',
      FATHOM_EMBED_MODEL: 'bge-m3',
      FATHOM_EMBED_DIMS: '1024',
      OLLAMA_HOST: 'http://127.0.0.1:11434',
    })
    assert.equal(custom.provider, 'custom')
    assert.equal(custom.baseUrl, 'http://localhost:8000/v1')
    assert.equal(custom.dimensions, 1024)

    const ollama = resolveVectorEnv({ OLLAMA_HOST: '127.0.0.1:11434' })
    assert.equal(ollama.provider, 'ollama')
    assert.equal(ollama.baseUrl, 'http://127.0.0.1:11434/v1')
    assert.equal(ollama.model, 'nomic-embed-text')

    const openai = resolveVectorEnv({ OPENAI_API_KEY: 'sk-test' })
    assert.equal(openai.provider, 'openai')
    assert.equal(openai.baseUrl, 'https://api.openai.com/v1')

    const sf = resolveVectorEnv({ SILICONFLOW_API_KEY: 'sf-test' })
    assert.equal(sf.provider, 'siliconflow')
    assert.equal(sf.model, 'BAAI/bge-m3')
  })

  it('exportMarkdown / exportJsonl / importJsonl / conflicts 闭环与 MCP 新增 3 工具', () => withTempDataDir(async () => {
    const { createMemoryStore } = await import('../src/features/memory.js')
    const { createMcpHandler, MCP_TOOLS } = await import('../src/mcp/server.js')
    const cfg = { ownerQQ: '10001', botQQ: '10002', memory: { enabled: true, profileOnlyAcquainted: false } }
    const store = createMemoryStore({ dsh: {}, getConfig: () => cfg, hub: {}, log: { info() {}, warn() {}, debug() {} } })
    try {
      store.add({ text: '主人住在上海静安区', about: '10001', aboutName: '主人', tags: ['城市'], importance: 0.8 })
      store.add({ text: '主人住在上海徐汇区', about: '10001', aboutName: '主人', tags: ['城市'], importance: 0.85 })
      const md = store.exportMarkdown({ includeOutdated: true })
      assert.ok(md.includes('---'))
      assert.ok(md.includes('# fathom-memory Export'))
      assert.ok(md.includes('## 主人'))
      assert.ok(md.includes('#城市'))

      const jsonl = store.exportJsonl({ includeOutdated: false })
      assert.ok(jsonl.trim().length > 0)

      // Dedupe skips existing fact
      const dupRes = store.importJsonl(jsonl, { dedupe: true })
      assert.equal(dupRes.ok, true)
      assert.equal(dupRes.imported, 0)
      assert.ok(dupRes.skipped >= 1)

      // Import a brand-new record + malformed line safely reported
      const impRes = store.importJsonl(JSON.stringify({ recordType: 'item', text: '主人喜欢喝乌龙茶', about: '10001' }) + '\nnot-json')
      assert.equal(impRes.imported, 1)
      assert.equal(impRes.errors.length, 1)

      const audit = store.conflicts()
      assert.ok(audit.total >= 0)
      assert.ok(Array.isArray(audit.unresolved))
      assert.ok(Array.isArray(audit.superseded))

      // MCP v0.4.0 exposes 13 tools and handles new tools cleanly
      const mcp = createMcpHandler(store)
      const init = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' })
      assert.equal(init.result.serverInfo.version, '0.4.0')
      assert.equal(MCP_TOOLS.length, 13)

      const expRes = JSON.parse((await mcp.handleMessage({
        jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_export', arguments: { format: 'markdown' } },
      })).result.content[0].text)
      assert.equal(expRes.format, 'markdown')
      assert.ok(expRes.content.includes('乌龙茶'))

      const cRes = JSON.parse((await mcp.handleMessage({
        jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_conflicts', arguments: {} },
      })).result.content[0].text)
      assert.equal(typeof cRes.total, 'number')

      const vRes = JSON.parse((await mcp.handleMessage({
        jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memory_vector_sync', arguments: {} },
      })).result.content[0].text)
      assert.equal(vRes.ok, true)
    } finally {
      store.close()
    }
  }))
})
