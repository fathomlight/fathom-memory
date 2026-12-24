import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempDirs = []
function makeTempDir(prefix = 'fathom-mem-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

describe('fathom-memory 核心优化测试', () => {
  it('CRUD、history 修订留痕、墓碑恢复与 sameFact/conflicting', async () => {
    const dir = makeTempDir()
    process.env.FATHOM_MEMORY_DATA_DIR = dir
    const { createMemoryStore, sameFact, conflicting } = await import('../src/features/memory.js')
    assert.equal(conflicting('主人明天去北京', '主人明天去上海'), true)
    assert.equal(conflicting('主人喜欢吃辣', '主人不喜欢吃辣'), true)
    assert.equal(sameFact('主人喜欢吃白米饭加卤蛋', '主人喜欢吃白米饭加卤蛋'), true)

    const cfg = { ownerQQ: '10001', botQQ: '10002', memory: { enabled: true, recallCount: 6, recallTotal: 12 } }
    const store = createMemoryStore({ dsh: {}, getConfig: () => cfg, setConfig: () => {}, hub: {}, log: { info() {}, warn() {}, debug() {} } })
    try {
      const added = store.add({ text: '主人周末想去青岛看海', about: '10001', aboutName: '主人', importance: 0.8 })
      assert.equal(added.ok, true)
      const id = added.id || store.list('青岛')[0]?.id
      assert.ok(id)

      const upd = store.update(id, { text: '主人下周想去青岛看日出' })
      assert.equal(upd.ok, true)
      const h = store.history(id)
      assert.equal(h.text, '主人下周想去青岛看日出')
      assert.ok(h.revisions.some((r) => r.text.includes('看海')))

      // 模拟被推翻打墓碑 → 不再参与常规召回 → restore 可恢复
      const { createMemoryStorage } = await import('../src/features/memory-store.js')
      const raw = createMemoryStorage({ directory: () => dir, log: { warn() {} } })
      const st = raw.load()
      const row = st.items.find((x) => x.id === id)
      row.invalidAt = Date.now()
      row.supersededBy = 'new-id'
      raw.save(st)
      raw.close()

      assert.equal(store.recall('青岛 日出', { limit: 5 }).length, 0)
      const restored = store.restore(id)
      assert.equal(restored.ok, true)
      assert.ok(store.recall('青岛 日出', { limit: 5 }).length >= 1)

      // 硬删除后不可再恢复
      store.remove(id)
      assert.equal(store.recall('青岛 日出', { limit: 5 }).length, 0)
      assert.equal(store.restore(id).ok, false)
    } finally {
      store.close()
    }
  })

  it('asOf 按日期回忆与群聊隐私隔离', async () => {
    const dir = makeTempDir()
    process.env.FATHOM_MEMORY_DATA_DIR = dir
    const { createMemoryStore } = await import('../src/features/memory.js')
    const cfg = { ownerQQ: '10001', botQQ: '10002', memory: { enabled: true, recallCount: 6, recallTotal: 12 } }
    const store = createMemoryStore({ dsh: {}, getConfig: () => cfg, setConfig: () => {}, hub: {}, log: { info() {}, warn() {}, debug() {} } })
    try {
      store.add({
        text: '主人正在减脂不吃晚饭',
        about: '10001',
        aboutName: '主人',
        chatId: 'private:10001',
        validFrom: '2026-10-01',
        validUntil: '2026-10-31',
      })
      store.add({
        text: '主人已经恢复正常吃晚饭',
        about: '10001',
        aboutName: '主人',
        chatId: 'private:10001',
        validFrom: '2026-11-01',
      })
      const oct = store.recall('减脂 晚饭', { asOf: '2026-10-15', limit: 5 })
      assert.ok(oct.some((x) => x.it.text.includes('正在减脂')))
      const nov = store.recall('减脂 晚饭', { asOf: '2026-11-15', limit: 5 })
      assert.ok(nov.some((x) => x.it.text.includes('恢复正常')))

      // 群聊社交视角不能泄露主人私聊记忆
      const groupHits = store.recall('晚饭', {
        ownerScope: false,
        scopeChatId: 'group:99999',
        excludeAbout: '10001',
        limit: 5,
      })
      assert.equal(groupHits.length, 0)
    } finally {
      store.close()
    }
  })

  it('memory-store.js 视图隔离不污染缓存与 SQLite 重启持久化', async () => {
    const dir = makeTempDir()
    const { createMemoryStorage } = await import('../src/features/memory-store.js')
    const s1 = createMemoryStorage({ directory: () => dir, log: { warn() {} } })
    s1.save({
      items: [{ id: 'a1', text: '测试持久化', at: 1000 }],
      gists: [{ id: 'g1', kind: 'gist', text: '摘要测试', originTexts: [{ id: 'o1', text: '被压缩的原文细节 12月31日' }] }],
    })
    const v1 = s1.load()
    // 故意就地修改返回视图数组
    v1.items.push({ id: 'dirty', text: '脏数据' })
    const v2 = s1.load()
    assert.equal(v2.items.length, 1)
    assert.equal(s1.status().backend, 'sqlite')
    s1.close()

    const s2 = createMemoryStorage({ directory: () => dir, log: { warn() {} } })
    const reloaded = s2.load()
    assert.equal(reloaded.items.length, 1)
    assert.equal(reloaded.items[0].text, '测试持久化')
    assert.equal(reloaded.gists[0].originTexts[0].text, '被压缩的原文细节 12月31日')
    s2.close()
  })

  it('expand(id) 支持从 gists[].originTexts 回溯原文', async () => {
    const dir = makeTempDir()
    process.env.FATHOM_MEMORY_DATA_DIR = dir
    const { createMemoryStorage } = await import('../src/features/memory-store.js')
    const { createMemoryStore } = await import('../src/features/memory.js')
    const raw = createMemoryStorage({ directory: () => dir, log: { warn() {} } })
    raw.save({
      items: [],
      gists: [{
        id: 'gist0001',
        kind: 'gist',
        source: 'gist',
        chatId: 'private:10001',
        text: '主人上周去体检了',
        originTexts: [{ id: 'm1', text: '主人12月10日早上去体检，记得空腹', at: 1000 }],
      }],
    })
    raw.close()

    const store = createMemoryStore({ dsh: {}, getConfig: () => ({ ownerQQ: '10001', botQQ: '10002', memory: { enabled: true } }), setConfig: () => {}, hub: {}, log: { info() {}, warn() {}, debug() {} } })
    try {
      const origin = store.expand('gist0001')
      assert.ok(Array.isArray(origin))
      assert.equal(origin.length, 1)
      assert.ok(origin[0].text.includes('12月10日'))
    } finally {
      store.close()
    }
  })

  it('vector-store.js 对齐解码、缓存、keep、clear 与原子落盘', async () => {
    const dir = makeTempDir()
    const file = join(dir, 'vecs.json')
    const { createVecStore } = await import('../src/features/vector-store.js')
    const vs = createVecStore(file, { model: 'test-model' })
    vs.put('a', Float32Array.from([1, 0, 0, 0]), 'sig-a')
    vs.put('b', Float32Array.from([0, 1, 0, 0]), 'sig-b')
    assert.equal(vs.size, 2)
    const hits = vs.topK(Float32Array.from([0.9, 0.1, 0, 0]), 2)
    assert.equal(hits[0].id, 'a')
    vs.keep(['a'])
    assert.equal(vs.size, 1)
    vs.flush()
    assert.equal(existsSync(file), true)

    const vs2 = createVecStore(file, { model: 'test-model' })
    assert.equal(vs2.size, 1)
    assert.equal(vs2.has('a'), true)
    vs2.clear()
    vs2.flush()
    assert.equal(vs2.size, 0)
  })

  it('rerank.js 兼容对象式 log 且远程失败静默回退原顺序', async () => {
    const { createReranker } = await import('../src/features/rerank.js')
    const warns = []
    const reranker = createReranker({
      getConfig: () => ({
        memory: {
          rerank: { enabled: true, provider: 'remote', baseUrl: 'https://example.invalid/v1', model: 'm', apiKey: 'k' },
        },
      }),
      log: { warn: (m) => warns.push(m) },
      fetchImpl: async () => { throw new Error('network down') },
    })
    const input = [{ it: { text: '甲' } }, { it: { text: '乙' } }]
    const out = await reranker.rank('查询', input)
    assert.deepEqual(out, input)
    assert.equal(warns.length, 1)
  })

  it('personas.js 空 ID 防护、默认名大肥鱼与旧称识别', async () => {
    const dir = makeTempDir()
    process.env.FATHOM_MEMORY_DATA_DIR = dir
    writeFileSync(join(dir, '.md'), '---\nname: 不应读到\n---\nbad', 'utf8')
    const { readPersona, selfName, selfNames, isSelfName } = await import('../src/persona/personas.js')
    assert.equal(readPersona(''), null)
    assert.equal(readPersona('../bad'), null)
    assert.equal(selfName({}), '大肥鱼')
    assert.ok(selfNames({}).includes('肥鱼'))
    assert.ok(isSelfName('大肥鱼', {}))
    assert.ok(isSelfName('鱼鱼', {}))
  })

  it('memory-graph.js 建边与三维布局 smoke test', async () => {
    const { buildEdges, layoutGraph3d } = await import('../src/features/memory-graph.js')
    const items = [
      { id: '1', text: '主人喜欢喝乌龙茶', about: '10001', aboutName: '主人', tags: ['饮品'], tier: 'long', importance: 0.7, at: 1000 },
      { id: '2', text: '主人下午常泡乌龙茶', about: '10001', aboutName: '主人', tags: ['饮品'], tier: 'long', importance: 0.6, at: 2000 },
    ]
    const edges = buildEdges(items)
    const layout = layoutGraph3d(items, { edges, now: 3000 })
    assert.ok(edges.length >= 1)
    assert.ok(layout.positions['1'])
    assert.ok(layout.positions['2'])
  })

  it('recallCount 未配置时默认 6，显式设为 0 时关闭直接召回', async () => {
    const dir = makeTempDir()
    process.env.FATHOM_MEMORY_DATA_DIR = dir
    const { createMemoryStore } = await import('../src/features/memory.js')

    const cfgDefault = { ownerQQ: '10001', botQQ: '10002', memory: { enabled: true } }
    const storeDefault = createMemoryStore({ dsh: {}, getConfig: () => cfgDefault, setConfig: () => {}, hub: {}, log: { info() {}, warn() {}, debug() {} } })
    try {
      storeDefault.add({ text: '主人喜欢喝手冲咖啡', about: '10001', aboutName: '主人', chatId: 'private:10001', importance: 0.7 })
      assert.ok(storeDefault.recall('手冲咖啡').length >= 1)
      assert.ok(storeDefault.recallHint({ kind: 'private', userId: '10001', nickname: '主人' }, '早上想喝咖啡').includes('手冲咖啡'))
    } finally {
      storeDefault.close()
    }

    const cfgZero = { ownerQQ: '10001', botQQ: '10002', memory: { enabled: true, recallCount: 0 } }
    const storeZero = createMemoryStore({ dsh: {}, getConfig: () => cfgZero, setConfig: () => {}, hub: {}, log: { info() {}, warn() {}, debug() {} } })
    try {
      assert.equal(storeZero.recall('手冲咖啡').length, 0)
      assert.equal(storeZero.recallHint({ kind: 'private', userId: '10001', nickname: '主人' }, '早上想喝咖啡'), '')
    } finally {
      storeZero.close()
    }
  })

  it('dataDir 优先使用 FATHOM_MEMORY_DATA_DIR 并向下兼容 AURABOT_DATA_DIR', async () => {
    const { dataDir } = await import('../src/core/store.js')
    const prevNew = process.env.FATHOM_MEMORY_DATA_DIR
    const prevOld = process.env.AURABOT_DATA_DIR
    try {
      const dirNew = makeTempDir('fathom-new-')
      const dirOld = makeTempDir('fathom-old-')
      process.env.FATHOM_MEMORY_DATA_DIR = dirNew
      process.env.AURABOT_DATA_DIR = dirOld
      assert.equal(dataDir(), dirNew)

      delete process.env.FATHOM_MEMORY_DATA_DIR
      assert.equal(dataDir(), dirOld)
    } finally {
      if (prevNew === undefined) delete process.env.FATHOM_MEMORY_DATA_DIR
      else process.env.FATHOM_MEMORY_DATA_DIR = prevNew
      if (prevOld === undefined) delete process.env.AURABOT_DATA_DIR
      else process.env.AURABOT_DATA_DIR = prevOld
    }
  })
})
