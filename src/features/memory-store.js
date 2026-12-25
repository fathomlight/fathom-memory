// 记忆的持久化边界：业务仍然整份 load/save，SQLite 内按行比较并原子提交。
// Schema 2 新增 SQLite FTS5（trigram）全文索引与 7 天滚动备份支持。
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { dataDir, readJson, writeJson } from '../core/store.js'

let NativeDatabase
let sqliteError
try { ({ DatabaseSync: NativeDatabase } = await import('node:sqlite')) } catch (error) { sqliteError = error }

export const MEMORY_SCHEMA = 2
export const MEMORY_FILES = ['memory.sqlite', 'memory.sqlite-wal', 'memory.sqlite-shm', 'memories.json', 'memory-json-fallback.json']
const empty = () => ({ items: [] })
const tables = ['items', 'gists', 'kv', 'meta']

function ftsTextOf(item) {
  if (!item || typeof item !== 'object') return ''
  return [
    item.text,
    item.aboutName,
    ...(Array.isArray(item.tags) ? item.tags : []),
    item.meta?.title,
    item.meta?.author,
  ].filter(Boolean).join(' ')
}

function hasFtsTable(db) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='items_fts'").get())
  } catch {
    return false
  }
}

function ensureFtsTable(db) {
  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(id UNINDEXED, content, tokenize = 'trigram')")
    return true
  } catch {
    return hasFtsTable(db)
  }
}

function backfillFts(db) {
  if (!hasFtsTable(db)) return
  db.exec('DELETE FROM items_fts')
  const ins = db.prepare('INSERT INTO items_fts (id, content) VALUES (?, ?)')
  for (const row of db.prepare('SELECT id, json FROM items').all()) {
    try {
      ins.run(row.id, ftsTextOf(JSON.parse(row.json)))
    } catch { /* ignore malformed row */ }
  }
}

/** 将查询拆分为安全的 FTS5 trigram 词条（至少 3 字符，剥离所有 FTS5 语法符）。 */
function ftsTermsOf(query) {
  const cleaned = String(query || '').toLowerCase().replace(/["*()\^\-:]+/g, ' ')
  const tokens = []
  for (const m of cleaned.matchAll(/[a-z0-9_]{3,}|[\u4e00-\u9fff]{3,}/g)) {
    tokens.push(m[0])
  }
  return [...new Set(tokens)].slice(0, 8)
}

function rowsOf(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state) || !Array.isArray(state.items)) throw new Error('记忆格式不正确')
  const rows = { items: new Map(), gists: new Map(), kv: new Map(), meta: new Map() }
  const collections = []
  for (const [key, value] of Object.entries(state)) {
    if (key === 'items' || key === 'gists') {
      if (!Array.isArray(value)) throw new Error(`${key} 不是数组`)
      value.forEach((item) => {
        if (!item || typeof item.id !== 'string' || !item.id || rows[key].has(item.id)) throw new Error(`${key} 有缺失或重复的 id，保留 JSON`)
        rows[key].set(item.id, { json: JSON.stringify(item) })
      })
      rows.meta.set(`${key}:order`, { json: JSON.stringify([...rows[key].keys()]) })
      collections.push(key)
    } else rows.kv.set(key, { json: JSON.stringify(value) })
  }
  // 元数据单独存，kv 只放其余顶层字段，也不占用用户可能已有的键。
  rows.meta.set('collections', { json: JSON.stringify(collections.sort()) })
  return rows
}

function readDatabase(db) {
  const meta = new Map(db.prepare('SELECT key, json FROM meta').all().map((r) => [r.key, JSON.parse(r.json)]))
  const collections = meta.get('collections') || []
  const state = Object.fromEntries(db.prepare('SELECT key, json FROM kv ORDER BY rowid').all().map((r) => [r.key, JSON.parse(r.json)]))
  for (const table of ['items', 'gists']) {
    const ranks = new Map((meta.get(`${table}:order`) || []).map((id, i) => [id, i]))
    const items = db.prepare(`SELECT id, json FROM ${table}`).all()
      .sort((a, b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity))
      .map((r) => JSON.parse(r.json))
    if (collections.includes(table) || items.length) state[table] = items
  }
  return state
}

function initialize(db) {
  db.exec('PRAGMA busy_timeout = 1000')
  const version = db.prepare('PRAGMA user_version').get().user_version
  if (version > MEMORY_SCHEMA) throw new Error(`记忆数据库版本 ${version} 比插件新，保留原库`)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL')
  if (version === MEMORY_SCHEMA) {
    return hasFtsTable(db) || ensureFtsTable(db)
  }
  if (version === 1) {
    const ftsOk = ensureFtsTable(db)
    db.exec('BEGIN IMMEDIATE')
    try {
      if (ftsOk) backfillFts(db)
      db.exec(`PRAGMA user_version = ${MEMORY_SCHEMA}`)
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    }
    return ftsOk
  }
  db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS gists (id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, json TEXT NOT NULL);
    PRAGMA user_version = ${MEMORY_SCHEMA};
    COMMIT;`)
  return ensureFtsTable(db)
}

function backupDayKey(now = Date.now()) {
  const d = new Date(now)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 列出 <root>/backups/ 下的滚动备份文件（按日期升序）。 */
export function listBackups(root = dataDir()) {
  const dir = join(root, 'backups')
  try {
    return readdirSync(dir)
      .filter((n) => /^memory-\d{4}-\d{2}-\d{2}\.json$/.test(n))
      .sort()
      .map((name) => join(dir, name))
  } catch {
    return []
  }
}

/**
 * 创建按日滚动的原子 JSON 快照备份（默认保留最近 7 天）。
 * 同一天默认跳过重复备份；传 force: true 可强制覆盖当天备份。
 */
export function createRollingBackup(root = dataDir(), { maxDays = 7, force = false, now = Date.now(), state = null } = {}) {
  const keepMax = Math.max(1, Math.floor(Number(maxDays) || 7))
  const dir = join(root, 'backups')
  const file = join(dir, `memory-${backupDayKey(now)}.json`)
  if (!force && existsSync(file)) {
    const existing = listBackups(root)
    return { ok: true, skipped: true, file, kept: existing.length, pruned: 0 }
  }
  let data = state
  if (!data) {
    const sqliteFile = join(root, 'memory.sqlite')
    if (existsSync(sqliteFile) && NativeDatabase && !existsSync(join(root, 'memory-json-fallback.json'))) {
      let db
      try {
        db = new NativeDatabase(sqliteFile)
        db.exec('PRAGMA busy_timeout = 1000')
        data = readDatabase(db)
      } finally {
        try { db?.close() } catch {}
      }
    } else if (existsSync(join(root, 'memories.json'))) {
      data = readJson(join(root, 'memories.json'), empty)
    } else {
      data = empty()
    }
  }
  mkdirSync(dir, { recursive: true })
  writeJson(file, data)
  const all = listBackups(root)
  let pruned = 0
  while (all.length > keepMax) {
    const oldest = all.shift()
    try { rmSync(oldest, { force: true }); pruned++ } catch {}
  }
  return { ok: true, skipped: false, file, kept: all.length, pruned }
}

/** Database 可注入，供不支持 SQLite 的运行环境及故障测试使用；null 明确选 JSON。 */
export function createMemoryStorage({ directory = () => dataDir(), log = console, Database = NativeDatabase } = {}) {
  let root
  let db
  let stmts = null
  let snapshot
  let lastState
  let backend
  let ftsAvailable = false
  let warned = false
  let fallbackReason = ''
  let dbFingerprint = '' // 上次读到或写入时的库文件指纹；没变就不再全量重读（注入每轮会 load 十几次）
  let viewMemo = null
  const path = (name) => join(root, name)
  // 指纹 = 主库 + WAL 的大小/时间。外部进程（备份、另开的实例）改过库时必须重新读盘。
  const fingerprintOf = () => {
    const stamp = (file) => { try { const s = statSync(file); return s.size + ':' + s.mtimeMs } catch { return '-' } }
    return stamp(path('memory.sqlite')) + '|' + stamp(path('memory.sqlite-wal'))
  }
  const warn = (error) => {
    fallbackReason = error?.message || String(error)
    if (!warned) { log?.warn?.(`记忆存储改用 JSON：${fallbackReason}`); warned = true }
  }
  const closeDatabase = () => { stmts = null; try { db?.close() } catch {} db = null }
  const ensureStatements = () => {
    if (!db || stmts) return stmts
    const ftsReady = ftsAvailable && hasFtsTable(db)
    stmts = {
      putItem: db.prepare('INSERT INTO items (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json=excluded.json'),
      delItem: db.prepare('DELETE FROM items WHERE id = ?'),
      putGist: db.prepare('INSERT INTO gists (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json=excluded.json'),
      delGist: db.prepare('DELETE FROM gists WHERE id = ?'),
      putKv: db.prepare('INSERT INTO kv (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json=excluded.json'),
      delKv: db.prepare('DELETE FROM kv WHERE key = ?'),
      putMeta: db.prepare('INSERT INTO meta (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json=excluded.json'),
      delMeta: db.prepare('DELETE FROM meta WHERE key = ?'),
      ftsDel: ftsReady ? db.prepare('DELETE FROM items_fts WHERE id = ?') : null,
      ftsIns: ftsReady ? db.prepare('INSERT INTO items_fts (id, content) VALUES (?, ?)') : null,
      ftsSearch: ftsReady ? db.prepare('SELECT id, bm25(items_fts) AS rank FROM items_fts WHERE items_fts MATCH ? ORDER BY rank LIMIT ?') : null,
    }
    return stmts
  }
  const selectDirectory = () => {
    const next = typeof directory === 'function' ? directory() : directory
    if (root === next) return
    closeDatabase()
    root = next
    snapshot = lastState = backend = undefined
    ftsAvailable = false
    dbFingerprint = ''
    viewMemo = null
    warned = false
  }
  function jsonState() {
    const file = path('memories.json')
    if (existsSync(file)) return readJson(file, () => structuredClone(lastState || empty()))
    if (lastState) return structuredClone(lastState)
    try {
      const backups = readdirSync(root).filter((n) => /^memories\.migrated-.*\.json$/.test(n)).sort()
      return backups.length ? readJson(path(backups.at(-1)), empty) : empty()
    } catch { return empty() }
  }
  function fallback(error) {
    warn(error)
    closeDatabase()
    backend = 'json'
    ftsAvailable = false
    viewMemo = null
    if (lastState && !existsSync(path('memories.json'))) {
      try { writeJson(path('memories.json'), lastState) } catch (error) { log?.warn?.('记忆 JSON 恢复快照写入失败：', error.message) }
    }
  }
  function archiveJson() {
    const file = path('memories.json')
    if (!existsSync(file)) return
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    let backup = path(`memories.migrated-${stamp}.json`)
    for (let n = 1; existsSync(backup); n++) backup = path(`memories.migrated-${stamp}-${n}.json`)
    renameSync(file, backup)
  }
  function writeRows(state, { verify = false } = {}) {
    const next = rowsOf(state)
    const previous = snapshot || { items: new Map(), gists: new Map(), kv: new Map(), meta: new Map() }
    const s = ensureStatements()
    const putMap = { items: s.putItem, gists: s.putGist, kv: s.putKv, meta: s.putMeta }
    const delMap = { items: s.delItem, gists: s.delGist, kv: s.delKv, meta: s.delMeta }
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const table of tables) {
        const put = putMap[table]
        const del = delMap[table]
        for (const id of previous[table].keys()) {
          if (!next[table].has(id)) {
            del.run(id)
            if (table === 'items' && s.ftsDel) s.ftsDel.run(id)
          }
        }
        for (const [id, row] of next[table]) {
          const old = previous[table].get(id)
          if (old?.json === row.json) continue
          put.run(id, row.json)
          if (table === 'items' && s.ftsDel && s.ftsIns) {
            let oldText = null
            if (old?.json) {
              try { oldText = ftsTextOf(JSON.parse(old.json)) } catch {}
            }
            const newText = ftsTextOf(JSON.parse(row.json))
            if (oldText !== newText) {
              s.ftsDel.run(id)
              s.ftsIns.run(id, newText)
            }
          }
        }
      }
      if (verify) {
        for (const table of tables) {
          if (db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count !== next[table].size) throw new Error(`迁移核对失败：${table} 条数不一致`)
        }
        if (!isDeepStrictEqual(readDatabase(db), state)) throw new Error('迁移核对失败：记忆内容不一致')
      }
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    }
    snapshot = next
    lastState = structuredClone(state)
  }
  function openDatabase() {
    selectDirectory()
    if (backend === 'json') return
    if (existsSync(path('memory.sqlite')) && existsSync(path('memory-json-fallback.json'))) {
      fallback(new Error('上次 SQLite 写入失败，继续使用 JSON，避免读到旧数据'))
      return
    }
    if (backend === 'sqlite') {
      if (db) return
      try {
        db = new Database(path('memory.sqlite'))
        db.exec('PRAGMA busy_timeout = 1000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL')
        ftsAvailable = hasFtsTable(db)
        stmts = null
        ensureStatements()
      } catch (error) { fallback(error) }
      return
    }
    if (!Database) {
      const detail = sqliteError?.message || 'node:sqlite 不可用'
      fallback(new Error(detail + (existsSync(path('memory.sqlite')) ? '；原库保留，当前只能读取 JSON 或迁移时的备份，可能缺少后续改动' : '')))
      return
    }
    const file = path('memory.sqlite')
    const staging = path('memory.sqlite.migrating')
    const migrating = !existsSync(file)
    try {
      mkdirSync(root, { recursive: true })
      if (migrating) {
        for (const suffix of ['', '-wal', '-shm']) rmSync(staging + suffix, { force: true })
        const state = existsSync(path('memories.json')) ? readJson(path('memories.json'), null) : empty()
        rowsOf(state)
        db = new Database(staging)
        ftsAvailable = initialize(db)
        writeRows(state, { verify: true })
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
        if (checkpoint.busy) throw new Error('迁移数据库仍被占用')
        closeDatabase()
        renameSync(staging, file)
        archiveJson()
      }
      db = new Database(file)
      ftsAvailable = initialize(db)
      db.exec('PRAGMA busy_timeout = 1000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL')
      stmts = null
      ensureStatements()
      const state = readDatabase(db)
      snapshot = rowsOf(state)
      lastState = state
      backend = 'sqlite'
      dbFingerprint = fingerprintOf()
      if (existsSync(path('memories.json')) && isDeepStrictEqual(readJson(path('memories.json'), null), state)) archiveJson()
    } catch (error) {
      fallback(error)
      if (migrating) {
        for (const suffix of ['', '-wal', '-shm']) { try { rmSync(staging + suffix, { force: true }) } catch {} }
      }
    }
  }
  const viewOf = (state) => {
    if (!state || typeof state !== 'object') return state
    const view = { ...state }
    if (Array.isArray(state.items)) view.items = state.items.slice()
    if (Array.isArray(state.gists)) view.gists = state.gists.slice()
    return view
  }
  function load() {
    if (backend === 'sqlite' && lastState && db) {
      const stamp = fingerprintOf()
      if (stamp === dbFingerprint) {
        viewMemo = { stamp, at: Date.now() }
        return viewOf(lastState)
      }
      viewMemo = null
    }
    openDatabase()
    if (backend === 'sqlite') {
      try {
        const state = readDatabase(db)
        snapshot = rowsOf(state)
        lastState = structuredClone(state)
        dbFingerprint = fingerprintOf()
        return viewOf(lastState)
      } catch (error) { fallback(error) }
    }
    lastState = jsonState()
    return structuredClone(lastState)
  }
  function save(state) {
    openDatabase()
    if (backend === 'sqlite') {
      try {
        writeRows(state)
        lastState = structuredClone(state)
        dbFingerprint = fingerprintOf()
        viewMemo = null
        return
      } catch (error) { fallback(error) }
    }
    if (existsSync(path('memory.sqlite'))) {
      writeJson(path('memories.json'), lastState || jsonState())
      writeJson(path('memory-json-fallback.json'), { reason: fallbackReason, at: Date.now() })
    }
    writeJson(path('memories.json'), state)
    lastState = structuredClone(state)
    viewMemo = null
  }
  /** 增量快路径：只写入变更的少量 items/gists/kv 行，避免 O(N) 全量序列化与比对。 */
  function patchItems({ items = [], gists = [], kv = null, state = null } = {}) {
    openDatabase()
    if (backend !== 'sqlite' || !db || !snapshot) {
      save(state || lastState || empty())
      return
    }
    try {
      const s = ensureStatements()
      const touched = { items: [], gists: [], kv: [] }
      const newOrder = { items: false, gists: false }
      for (const item of items) {
        if (!item || typeof item.id !== 'string' || !item.id) continue
        const json = JSON.stringify(item)
        const old = snapshot.items.get(item.id)
        if (old?.json === json) continue
        if (!old) newOrder.items = true
        touched.items.push({ id: item.id, json, oldJson: old?.json || null, item })
      }
      for (const gist of gists) {
        if (!gist || typeof gist.id !== 'string' || !gist.id) continue
        const json = JSON.stringify(gist)
        const old = snapshot.gists.get(gist.id)
        if (old?.json === json) continue
        if (!old) newOrder.gists = true
        touched.gists.push({ id: gist.id, json })
      }
      if (kv && typeof kv === 'object') {
        for (const [key, val] of Object.entries(kv)) {
          const json = JSON.stringify(val)
          const old = snapshot.kv.get(key)
          if (old?.json === json) continue
          touched.kv.push({ key, json, val })
        }
      }
      if (!touched.items.length && !touched.gists.length && !touched.kv.length) return

      db.exec('BEGIN IMMEDIATE')
      try {
        for (const entry of touched.items) {
          s.putItem.run(entry.id, entry.json)
          if (s.ftsDel && s.ftsIns) {
            let oldText = null
            if (entry.oldJson) {
              try { oldText = ftsTextOf(JSON.parse(entry.oldJson)) } catch {}
            }
            const newText = ftsTextOf(entry.item)
            if (oldText !== newText) {
              s.ftsDel.run(entry.id)
              s.ftsIns.run(entry.id, newText)
            }
          }
        }
        for (const entry of touched.gists) {
          s.putGist.run(entry.id, entry.json)
        }
        for (const entry of touched.kv) {
          s.putKv.run(entry.key, entry.json)
        }
        if (newOrder.items) {
          const ids = [...snapshot.items.keys(), ...touched.items.filter((e) => !snapshot.items.has(e.id)).map((e) => e.id)]
          const orderJson = JSON.stringify(ids)
          s.putMeta.run('items:order', orderJson)
          snapshot.meta.set('items:order', { json: orderJson })
        }
        if (newOrder.gists) {
          const ids = [...snapshot.gists.keys(), ...touched.gists.filter((e) => !snapshot.gists.has(e.id)).map((e) => e.id)]
          const orderJson = JSON.stringify(ids)
          s.putMeta.run('gists:order', orderJson)
          snapshot.meta.set('gists:order', { json: orderJson })
          const cols = JSON.parse(snapshot.meta.get('collections')?.json || '["items"]')
          if (!cols.includes('gists')) {
            const colsJson = JSON.stringify([...cols, 'gists'].sort())
            s.putMeta.run('collections', colsJson)
            snapshot.meta.set('collections', { json: colsJson })
          }
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
      for (const entry of touched.items) snapshot.items.set(entry.id, { json: entry.json })
      for (const entry of touched.gists) snapshot.gists.set(entry.id, { json: entry.json })
      for (const entry of touched.kv) snapshot.kv.set(entry.key, { json: entry.json })
      if (state) lastState = structuredClone(state)
      dbFingerprint = fingerprintOf()
    } catch (error) {
      fallback(error)
      save(state || lastState || empty())
    }
  }
  /** 使用 SQLite FTS5（trigram）执行全文索引检索；查询词不足 3 字符或 FTS5 不可用时安全返回 []。 */
  function searchFts(query, { limit = 50 } = {}) {
    const terms = ftsTermsOf(query)
    if (!terms.length) return []
    const take = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)))
    openDatabase()
    if (backend !== 'sqlite' || !db || !ftsAvailable) return []
    try {
      const s = ensureStatements()
      if (!s?.ftsSearch) return []
      const matchExpr = terms.map((t) => `"${t}"`).join(' OR ')
      return s.ftsSearch.all(matchExpr, take)
        .map((r) => ({ id: r.id, rank: Number(r.rank) || 0 }))
    } catch {
      return []
    }
  }
  return {
    load,
    save,
    patchItems,
    searchFts,
    backup: (opts = {}) => {
      const targetRoot = root || (typeof directory === 'function' ? directory() : directory)
      return createRollingBackup(targetRoot, { ...opts, state: opts.state ?? lastState ?? null })
    },
    backups: () => {
      const targetRoot = root || (typeof directory === 'function' ? directory() : directory)
      return listBackups(targetRoot)
    },
    status: () => {
      openDatabase()
      const fts = Boolean(ftsAvailable)
      return { backend, schema: backend === 'sqlite' ? MEMORY_SCHEMA : null, fts, reason: backend === 'json' ? fallbackReason : '' }
    },
    close: () => { closeDatabase(); backend = undefined; snapshot = undefined; ftsAvailable = false; dbFingerprint = '' },
  }
}

/** 同步锁住写入并一起读取主库与 WAL、JSON 回退状态；不能逐个异步读取活库。 */
export function captureMemoryBackup(root = dataDir()) {
  const file = join(root, 'memory.sqlite')
  const files = new Map()
  let db
  try {
    if (existsSync(file)) {
      if (!NativeDatabase) throw sqliteError || new Error('node:sqlite 不可用，无法安全备份 SQLite')
      db = new NativeDatabase(file)
      db.exec('PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE')
      files.set('memory.sqlite', readFileSync(file))
      if (existsSync(file + '-wal')) files.set('memory.sqlite-wal', readFileSync(file + '-wal'))
    }
    for (const name of ['memories.json', 'memory-json-fallback.json']) {
      if (existsSync(join(root, name))) files.set(name, readFileSync(join(root, name)))
    }
    db?.exec('ROLLBACK')
    return files
  } finally { db?.close() }
}
