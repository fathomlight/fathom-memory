import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const here = dirname(fileURLToPath(import.meta.url))
const tempDirs = []
function makeTempDir(prefix = 'fathom-v2-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

describe('fathom-memory v0.2.0 架构与能力测试', () => {
  it('模块化拆分：memory-text.js 与 memory-parse.js 导出与 memory.js 一致', async () => {
    const textMod = await import('../src/features/memory-text.js')
    const parseMod = await import('../src/features/memory-parse.js')
    const mainMod = await import('../src/features/memory.js')

    assert.equal(mainMod.tokenize, textMod.tokenize)
    assert.equal(mainMod.sameFact, textMod.sameFact)
    assert.equal(mainMod.conflicting, textMod.conflicting)
    assert.equal(mainMod.isCurrent, textMod.isCurrent)
    assert.equal(mainMod.memoryLine, textMod.memoryLine)
    assert.equal(mainMod.parseFacts, parseMod.parseFacts)
    assert.equal(mainMod.parseExtraction, parseMod.parseExtraction)
    assert.equal(mainMod.compressionClusters, parseMod.compressionClusters)
    assert.equal(mainMod.COMPRESS, parseMod.COMPRESS)
  })

  it('SQLite Schema 1→2 自动迁移、FTS5 trigram 检索同步与特殊字符防护', async () => {
    const dir = makeTempDir('fathom-fts-mig-')
    const dbFile = join(dir, 'memory.sqlite')
    // 手动创建 Schema 1 老库
    const legacy = new DatabaseSync(dbFile)
    legacy.exec(`
      CREATE TABLE items (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE gists (id TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE kv (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE meta (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      PRAGMA user_version = 1;
    `)
    const seed = { id: 'old1', text: '主人早上习惯喝冰美式咖啡', about: '10001', tags: ['饮品'], at: 1000 }
    legacy.prepare('INSERT INTO items (id, json) VALUES (?, ?)').run('old1', JSON.stringify(seed))
    legacy.prepare('INSERT INTO meta (key, json) VALUES (?, ?)').run('items:order', JSON.stringify(['old1']))
    legacy.prepare('INSERT INTO meta (key, json) VALUES (?, ?)').run('collections', JSON.stringify(['items']))
    legacy.close()

    const { createMemoryStorage, MEMORY_SCHEMA } = await import('../src/features/memory-store.js')
    const storage = createMemoryStorage({ directory: () => dir, log: { warn() {} } })
    try {
      const st = storage.status()
      assert.equal(st.backend, 'sqlite')
      assert.equal(st.schema, MEMORY_SCHEMA)
      assert.equal(st.fts, true)

      // 迁移回填后立刻可查
      const hits1 = storage.searchFts('冰美式')
      assert.ok(hits1.some((h) => h.id === 'old1'))

      // 新增条目自动同步进 FTS5
      const state = storage.load()
      state.items.push({ id: 'new2', text: '周末去大理苍山徒步看云海', about: '10001', tags: ['旅行'], at: 2000 })
      storage.save(state)
      assert.ok(storage.searchFts('苍山徒步').some((h) => h.id === 'new2'))

      // 删除条目自动从 FTS5 移除
      state.items = state.items.filter((x) => x.id !== 'old1')
      storage.save(state)
      assert.equal(storage.searchFts('冰美式').length, 0)

      // 特殊语法字符与过短词不抛错
      assert.deepEqual(storage.searchFts('"a*b(c):d-e"'), [])
      assert.deepEqual(storage.searchFts('茶'), [])
    } finally {
      storage.close()
    }
  })

  it('7 天滚动备份：创建、当日跳过、强制覆盖与超期自动裁剪', async () => {
    const dir = makeTempDir('fathom-backup-')
    const bdir = join(dir, 'backups')
    mkdirSync(bdir, { recursive: true })
    // 预置 8 份历史备份
    for (let d = 1; d <= 8; d++) {
      writeFileSync(join(bdir, `memory-2026-01-0${d}.json`), '{"items":[]}', 'utf8')
    }

    const { createRollingBackup, listBackups } = await import('../src/features/memory-store.js')
    const now = Date.parse('2026-12-24T10:00:00+08:00')
    const r1 = createRollingBackup(dir, { maxDays: 7, now, state: { items: [{ id: 'b1', text: '备份测试' }] } })
    assert.equal(r1.ok, true)
    assert.equal(r1.skipped, false)
    assert.equal(r1.kept, 7)
    assert.equal(r1.pruned, 2)
    assert.equal(existsSync(r1.file), true)

    // 同日默认跳过
    const r2 = createRollingBackup(dir, { maxDays: 7, now, state: { items: [] } })
    assert.equal(r2.skipped, true)

    // force 覆盖成功
    const r3 = createRollingBackup(dir, { maxDays: 7, force: true, now, state: { items: [{ id: 'b2', text: '新内容' }] } })
    assert.equal(r3.skipped, false)
    assert.equal(listBackups(dir).length, 7)
  })

  it('双时态关系边：supersede 不硬删，支持 asOf 回溯与 includeHistory', async () => {
    const dir = makeTempDir('fathom-bitemp-')
    process.env.FATHOM_MEMORY_DATA_DIR = dir
    const { createMemoryStore } = await import('../src/features/memory.js')
    const cfg = { ownerQQ: '10001', botQQ: '10002', memory: { enabled: true, profileOnlyAcquainted: false } }
    const store = createMemoryStore({ dsh: {}, getConfig: () => cfg, setConfig: () => {}, hub: {}, log: { info() {}, warn() {}, debug() {} } })
    try {
      store.setProfile('10001', { name: '主人' })
      store.setProfile('20001', { name: '小陈' })

      const r1 = store.saveRelation({
        subj: '主人', subjQq: '10001', pred: '同事', obj: '小陈', objQq: '20001',
        chatId: 'private:10001', speaker: '10001', validFrom: '2026-08-01',
      })
      const r2 = store.saveRelation({
        subj: '主人', subjQq: '10001', pred: '合作伙伴', obj: '小陈', objQq: '20001',
        chatId: 'private:10001', speaker: '10001', validFrom: '2026-11-01',
      })
      assert.equal(r1.ok, true)
      assert.equal(r2.ok, true)

      const cur = store.personaGraph().links
      assert.equal(cur.length, 1)
      assert.equal(cur[0].label, '合作伙伴')

      const past = store.personaGraph({ asOf: '2026-09-15' }).links
      assert.equal(past.length, 1)
      assert.equal(past[0].label, '同事')

      const all = store.personaGraph({ includeHistory: true }).links
      assert.equal(all.length, 2)
      const oldEdge = all.find((l) => l.id === r1.id)
      assert.equal(oldEdge.supersededBy, r2.id)
    } finally {
      store.close()
    }
  })

  it('MCP Server handler 全链路与 stdio 子进程冒烟验证', async () => {
    const dir = makeTempDir('fathom-mcp-')
    process.env.FATHOM_MEMORY_DATA_DIR = dir
    const { createMemoryStore } = await import('../src/features/memory.js')
    const { createMcpHandler, MCP_TOOLS } = await import('../src/mcp/server.js')

    const store = createMemoryStore({
      dsh: {},
      getConfig: () => ({ ownerQQ: '10001', botQQ: '10002', memory: { enabled: true } }),
      setConfig: () => {},
      hub: {},
      log: { info() {}, warn() {}, debug() {} },
    })
    try {
      const mcp = createMcpHandler(store)
      const init = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' })
      assert.equal(init.result.serverInfo.name, 'fathom-memory')

      const list = await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      assert.equal(list.result.tools.length, MCP_TOOLS.length)
      assert.equal(list.result.tools.length, 10)

      const addedRaw = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'memory_add', arguments: { text: 'MCP 写入测试：喜欢手冲咖啡', about: '10001' } },
      })
      const added = JSON.parse(addedRaw.result.content[0].text)
      assert.equal(added.ok, true)

      const recallRaw = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'memory_recall', arguments: { query: '手冲咖啡', limit: 3 } },
      })
      const hits = JSON.parse(recallRaw.result.content[0].text)
      assert.ok(hits.some((h) => h.id === added.id))

      await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'memory_update', arguments: { id: added.id, text: 'MCP 更新测试：喜欢耶加雪菲手冲' } },
      })
      const histRaw = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'memory_history', arguments: { id: added.id } },
      })
      const hist = JSON.parse(histRaw.result.content[0].text)
      assert.ok(hist.revisions.some((r) => r.text.includes('喜欢手冲咖啡')))

      const backupRaw = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'memory_backup', arguments: { force: true } },
      })
      assert.equal(JSON.parse(backupRaw.result.content[0].text).ok, true)

      const statsRaw = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'memory_stats', arguments: {} },
      })
      const stats = JSON.parse(statsRaw.result.content[0].text)
      assert.equal(stats.storage.fts, true)
      assert.ok(stats.backupCount >= 1)

      const badTool = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'not_exist', arguments: {} },
      })
      assert.equal(badTool.result.isError, true)
    } finally {
      store.close()
    }

    // 真实 stdio 子进程冒烟验证（确认 stdout 纯净，只输出 JSON-RPC 行）
    const binPath = join(here, '..', 'bin', 'mcp-server.mjs')
    const stdoutLines = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [binPath], {
        env: { ...process.env, FATHOM_MEMORY_DATA_DIR: dir },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let out = ''
      child.stdout.on('data', (d) => { out += d.toString('utf8') })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`mcp-server exited with ${code}`))
        else resolve(out.trim().split('\n').filter(Boolean))
      })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n')
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
      child.stdin.end()
    })
    assert.equal(stdoutLines.length, 2)
    assert.equal(JSON.parse(stdoutLines[0]).result.protocolVersion, '2024-11-05')
    assert.equal(JSON.parse(stdoutLines[1]).result.tools.length, 10)
  })
})
