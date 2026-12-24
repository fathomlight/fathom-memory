// Offline retrieval quality benchmark for fathom-memory.
// Run: npm run eval

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cases = JSON.parse(readFileSync(join(here, 'cases.json'), 'utf8'))

const evalDir = mkdtempSync(join(tmpdir(), 'fathom-memory-eval-'))
process.env.FATHOM_MEMORY_DATA_DIR = evalDir

const { createMemoryStore } = await import('../src/features/memory.js')
const { createMemoryStorage } = await import('../src/features/memory-store.js')

const cfg = {
  ownerQQ: cases.ownerQQ,
  botQQ: cases.botQQ,
  memory: { enabled: true, recallTotal: 12, profileOnlyAcquainted: false },
}
const quietLog = { info() {}, warn() {}, debug() {} }

const store = createMemoryStore({
  dsh: {},
  getConfig: () => cfg,
  setConfig: () => {},
  hub: {},
  log: quietLog,
})

let exitCode = 0
try {
  // Seed benchmark corpus
  const keyToId = new Map()
  const idToKey = new Map()
  for (const f of cases.facts) {
    const res = store.add({
      text: f.text,
      about: f.about,
      aboutName: f.aboutName,
      chatId: f.chatId,
      importance: f.importance,
      tags: f.tags,
      validFrom: f.validFrom,
      validUntil: f.validUntil,
    })
    if (!res.ok || !res.id) throw new Error(`Failed to seed fact "${f.key}": ${res.message || 'unknown error'}`)
    keyToId.set(f.key, res.id)
    idToKey.set(res.id, f.key)
  }

  // 1. Factual Recall (Hit@1, Recall@3, MRR)
  let hit1 = 0
  let recall3 = 0
  let mrrSum = 0
  for (const q of cases.factualQueries) {
    const targetId = keyToId.get(q.expectKey)
    const hits = store.recall(q.query, { limit: 5 })
    const rankIdx = hits.findIndex((h) => h.it?.id === targetId)
    if (rankIdx === 0) hit1++
    if (rankIdx >= 0 && rankIdx < 3) recall3++
    if (rankIdx >= 0) mrrSum += 1 / (rankIdx + 1)
  }
  const nFactual = cases.factualQueries.length
  const hit1Rate = hit1 / nFactual
  const recall3Rate = recall3 / nFactual
  const mrr = mrrSum / nFactual

  // 2. Temporal asOf Accuracy
  let tempPass = 0
  for (const q of cases.temporalQueries) {
    const expectId = keyToId.get(q.expectKey)
    const forbidId = keyToId.get(q.forbidKey)
    const hits = store.recall(q.query, { asOf: q.asOf, limit: 5 })
    const ids = hits.map((h) => h.it?.id)
    if (ids.includes(expectId) && !ids.includes(forbidId)) tempPass++
  }
  const tempAcc = tempPass / cases.temporalQueries.length

  // 3. Privacy Isolation
  let leaked = 0
  for (const q of cases.privacyQueries) {
    const hits = store.recall(q.query, {
      where: q.where,
      excludeAbout: q.forbidAbout,
      limit: 5,
    })
    for (const h of hits) {
      if (String(h.it?.about || '') === String(q.forbidAbout)) leaked++
    }
  }

  // 4. Lifecycle Traceability (tombstone/restore, history revisions, gist originTexts expand)
  let lifePass = 0
  const lifeTotal = 3

  // 4a. update() -> history().revisions
  const camId = keyToId.get('camera')
  store.update(camId, { text: '主人最近把富士微单带出门拍海边日出' })
  const hist = store.history(camId)
  if (hist && Array.isArray(hist.revisions) && hist.revisions.some((r) => String(r.text).includes('拍风景'))) {
    lifePass++
  }

  // 4b. tombstone -> excluded from recall -> restore() recovers
  const raw = createMemoryStorage({ directory: () => evalDir, log: quietLog })
  const st = raw.load()
  const target = st.items.find((x) => x.id === camId)
  target.invalidAt = Date.now()
  target.supersededBy = 'replaced-by-eval'
  st.gists = [
    ...(st.gists || []),
    {
      id: 'eval-gist-1',
      kind: 'gist',
      source: 'gist',
      chatId: `private:${cases.ownerQQ}`,
      text: '主人上周去体检一切正常',
      originTexts: [{ id: 'orig-1', text: '主人12月10日早晨空腹做年度体检，指标正常', at: 1000 }],
    },
  ]
  raw.save(st)
  raw.close()

  const hidden = store.recall('富士微单 海边日出', { limit: 5 }).every((h) => h.it?.id !== camId)
  const restored = store.restore(camId)
  const visibleAgain = restored.ok && store.recall('富士微单 海边日出', { limit: 5 }).some((h) => h.it?.id === camId)
  if (hidden && visibleAgain) lifePass++

  // 4c. expand(gistId) -> originTexts
  const expanded = store.expand('eval-gist-1')
  if (Array.isArray(expanded) && expanded.some((x) => String(x.text).includes('12月10日'))) {
    lifePass++
  }

  const lifeRate = lifePass / lifeTotal

  // 5. Bi-temporal Relation Edges (asOf accuracy)
  store.setProfile('10001', { name: '主人' })
  store.setProfile('20001', { name: '小陈' })
  const rel1 = store.saveRelation({
    subj: '主人', subjQq: '10001', pred: '同事', obj: '小陈', objQq: '20001',
    chatId: `private:${cases.ownerQQ}`, speaker: cases.ownerQQ, validFrom: '2026-08-01',
  })
  const rel2 = store.saveRelation({
    subj: '主人', subjQq: '10001', pred: '合作伙伴', obj: '小陈', objQq: '20001',
    chatId: `private:${cases.ownerQQ}`, speaker: cases.ownerQQ, validFrom: '2026-11-01',
  })
  let relPass = 0
  if (rel1.ok && rel2.ok) {
    const augLinks = store.personaGraph({ asOf: '2026-09-15' }).links
    const nowLinks = store.personaGraph().links
    const histLinks = store.personaGraph({ includeHistory: true }).links
    if (augLinks.length === 1 && augLinks[0].label === '同事') relPass++
    if (nowLinks.length === 1 && nowLinks[0].label === '合作伙伴') relPass++
    if (histLinks.length === 2 && histLinks.some((l) => l.supersededBy === rel2.id)) relPass++
  }

  // 6. SQLite FTS5 Full-Text Index Hit Rate & Latency
  const ftsQueries = cases.ftsQueries || []
  let ftsHit = 0
  const tStart = performance.now()
  for (const fq of ftsQueries) {
    const targetId = keyToId.get(fq.expectKey)
    const hits = store.ftsSearch(fq.query, { limit: 10 })
    if (hits.some((h) => h.id === targetId)) ftsHit++
  }
  const ftsAvgMs = ftsQueries.length ? (performance.now() - tStart) / ftsQueries.length : 0
  const ftsRate = ftsQueries.length ? ftsHit / ftsQueries.length : 1

  const rows = [
    ['Factual Hit@1', `${hit1}/${nFactual} (${(hit1Rate * 100).toFixed(1)}%)`, 'info'],
    ['Factual Recall@3', `${recall3}/${nFactual} (${(recall3Rate * 100).toFixed(1)}%)`, recall3Rate >= 0.85 ? 'PASS' : 'FAIL'],
    ['Factual MRR', mrr.toFixed(3), mrr >= 0.8 ? 'PASS' : 'FAIL'],
    ['Temporal asOf Acc', `${tempPass}/${cases.temporalQueries.length} (${(tempAcc * 100).toFixed(1)}%)`, tempAcc === 1 ? 'PASS' : 'FAIL'],
    ['Privacy Leakage', `${leaked}`, leaked === 0 ? 'PASS' : 'FAIL'],
    ['Lifecycle Checks', `${lifePass}/${lifeTotal} (${(lifeRate * 100).toFixed(1)}%)`, lifePass === lifeTotal ? 'PASS' : 'FAIL'],
    ['Bi-temporal Relations', `${relPass}/3 (${((relPass / 3) * 100).toFixed(1)}%)`, relPass === 3 ? 'PASS' : 'FAIL'],
    ['FTS5 Hit / Avg ms', `${ftsHit}/${ftsQueries.length} (${ftsAvgMs.toFixed(2)}ms)`, ftsRate === 1 && ftsAvgMs < 50 ? 'PASS' : 'FAIL'],
  ]

  console.log('\nfathom-memory 检索质量基准评测')
  console.log('─'.repeat(56))
  for (const [metric, value, status] of rows) {
    console.log(`${metric.padEnd(22)} ${value.padEnd(22)} [${status}]`)
  }
  console.log('─'.repeat(56))

  if (rows.some((r) => r[2] === 'FAIL')) exitCode = 1
} finally {
  store.close()
  try { rmSync(evalDir, { recursive: true, force: true }) } catch {}
}

process.exit(exitCode)
