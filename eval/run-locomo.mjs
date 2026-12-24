// LoCoMo-ZH 50-question long-term conversational memory benchmark.
// Evaluates: Single-Hop, Semantic Paraphrase (with ablation), Temporal asOf,
// Knowledge Update/Supersession, and Privacy & Abstention.
// Run: npm run eval:locomo

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const spec = JSON.parse(readFileSync(join(here, 'locomo-zh.json'), 'utf8'))

const evalDir = mkdtempSync(join(tmpdir(), 'fathom-locomo-zh-'))
process.env.FATHOM_MEMORY_DATA_DIR = evalDir

const { createMemoryStore } = await import('../src/features/memory.js')
const { createMemoryStorage } = await import('../src/features/memory-store.js')

const cfg = {
  ownerQQ: spec.ownerQQ,
  botQQ: spec.botQQ,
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
const latencies = []
const timedRecall = (q, opts) => {
  const t0 = performance.now()
  const out = store.recall(q, opts)
  latencies.push(performance.now() - t0)
  return out
}

try {
  // Seed corpus
  const keyToId = new Map()
  for (const f of spec.facts) {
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
    if (!res.ok || !res.id) throw new Error(`Seed failed: ${f.key}`)
    keyToId.set(f.key, res.id)
  }

  // Seed bi-temporal relations
  store.setProfile(spec.ownerQQ, { name: '主人' })
  store.setProfile('20001', { name: '小陈' })
  const rel1 = store.saveRelation({
    subj: '主人', subjQq: spec.ownerQQ, pred: '同事', obj: '小陈', objQq: '20001',
    chatId: `private:${spec.ownerQQ}`, speaker: spec.ownerQQ, validFrom: '2026-08-01',
  })
  const rel2 = store.saveRelation({
    subj: '主人', subjQq: spec.ownerQQ, pred: '合作伙伴', obj: '小陈', objQq: '20001',
    chatId: `private:${spec.ownerQQ}`, speaker: spec.ownerQQ, validFrom: '2026-11-01',
  })

  // 1. Single-Hop (10 cases)
  let singlePass = 0
  let singleMrr = 0
  for (const c of spec.singleHop) {
    const targetId = keyToId.get(c.expectKey)
    const hits = timedRecall(c.query, { limit: 5 })
    const idx = hits.findIndex((h) => h.it?.id === targetId)
    if (idx >= 0 && idx < 3) singlePass++
    if (idx >= 0) singleMrr += 1 / (idx + 1)
  }
  singleMrr /= spec.singleHop.length

  // 2. Semantic Paraphrase (10 cases) — Ablation: semanticExpand=false vs true
  let semBasePass = 0
  for (const c of spec.semanticParaphrase) {
    const targetId = keyToId.get(c.expectKey)
    const hits = timedRecall(c.query, { limit: 5, semanticExpand: false })
    const idx = hits.findIndex((h) => h.it?.id === targetId)
    if (idx >= 0 && idx < 3) semBasePass++
  }
  let semOnPass = 0
  let semOnMrr = 0
  const semMisses = []
  for (const c of spec.semanticParaphrase) {
    const targetId = keyToId.get(c.expectKey)
    const hits = timedRecall(c.query, { limit: 5, semanticExpand: true })
    const idx = hits.findIndex((h) => h.it?.id === targetId)
    if (idx >= 0 && idx < 3) semOnPass++
    else semMisses.push(`${c.query} (expect ${c.expectKey}, got ${hits.map((h) => h.it?.text?.slice(0, 12)).join(' | ')})`)
    if (idx >= 0) semOnMrr += 1 / (idx + 1)
  }
  semOnMrr /= spec.semanticParaphrase.length

  // 3. Temporal asOf (10 cases: 8 facts + 2 bi-temporal relations)
  let tempPass = 0
  for (const c of spec.temporalAsOf) {
    if (c.kind === 'fact') {
      const expectId = keyToId.get(c.expectKey)
      const forbidId = keyToId.get(c.forbidKey)
      const ids = timedRecall(c.query, { asOf: c.asOf, limit: 5 }).map((h) => h.it?.id)
      if (ids.includes(expectId) && !ids.includes(forbidId)) tempPass++
    } else {
      const links = store.personaGraph({ asOf: c.asOf }).links
      if (links.some((l) => l.label === c.expectLabel) && !links.some((l) => l.label === c.forbidLabel)) tempPass++
    }
  }

  // 4. Knowledge Update / Supersession / Recovery (10 checks)
  let updatePass = 0
  // 4a-4b: update + history revisions preserved (2)
  const kbdId = keyToId.get('keyboard')
  store.update(kbdId, { text: '主人新换了一把矮轴无线机械键盘' })
  const kbdHist = store.history(kbdId)
  if (kbdHist?.text.includes('矮轴无线')) updatePass++
  if (kbdHist?.revisions.some((r) => r.text.includes('静音红轴'))) updatePass++
  // 4c-4d: updated wording recallable, old wording absent from exact index (2)
  if (timedRecall('矮轴无线 机械键盘', { limit: 5 }).some((h) => h.it?.id === kbdId)) updatePass++
  if (timedRecall('静音红轴', { limit: 5, semanticExpand: false }).every((h) => h.it?.id !== kbdId)) updatePass++

  // 4e-4g: tombstone -> hidden -> restore -> visible (3)
  const raw = createMemoryStorage({ directory: () => evalDir, log: quietLog })
  const st = raw.load()
  const camId = keyToId.get('camera')
  const camRow = st.items.find((x) => x.id === camId)
  camRow.invalidAt = Date.now()
  camRow.supersededBy = 'locomo-supersede'
  st.gists = [
    {
      id: 'locomo-gist-1', kind: 'gist', source: 'gist', chatId: `private:${spec.ownerQQ}`,
      text: '主人十二月做过年度体检', originTexts: [{ id: 'og1', text: '主人12月10日早晨空腹做体检，血常规正常', at: 1000 }],
    },
    {
      id: 'locomo-gist-2', kind: 'gist', source: 'gist', chatId: `private:${spec.ownerQQ}`,
      text: '主人和朋友去看过展览', originTexts: [{ id: 'og2', text: '主人12月14日和阿泽去当代美术馆看摄影展', at: 2000 }],
    },
  ]
  raw.save(st)
  raw.close()

  if (timedRecall('富士微单 风景', { limit: 5 }).every((h) => h.it?.id !== camId)) updatePass++
  const restored = store.restore(camId)
  if (restored.ok && timedRecall('富士微单 风景', { limit: 5 }).some((h) => h.it?.id === camId)) updatePass++
  // Relation supersession link check (1)
  if (store.personaGraph({ includeHistory: true }).links.some((l) => l.id === rel1.id && l.supersededBy === rel2.id)) updatePass++

  // 4h-4j: expand() recovers original gist texts + hard delete non-recoverable (3)
  if (store.expand('locomo-gist-1')?.some((x) => x.text.includes('12月10日'))) updatePass++
  if (store.expand('locomo-gist-2')?.some((x) => x.text.includes('当代美术馆'))) updatePass++
  store.remove(camId)
  if (!store.restore(camId).ok) updatePass++

  // 5. Privacy Isolation (5) + Abstention (5) = 10 cases
  let privPass = 0
  let leaked = 0
  for (const c of spec.privacyAbstention.privacy) {
    const hits = timedRecall(c.query, { where: c.where, excludeAbout: c.forbidAbout, limit: 5 })
    const bad = hits.filter((h) => String(h.it?.about || '') === String(c.forbidAbout))
    if (!bad.length) privPass++
    leaked += bad.length
  }
  let abstPass = 0
  for (const c of spec.privacyAbstention.abstention) {
    const hits = timedRecall(c.query, { limit: 5, semanticExpand: true })
    if (hits.length === 0) abstPass++
  }

  const totalPass = singlePass + semOnPass + tempPass + updatePass + privPass + abstPass
  const totalCases = 50
  const avgMs = latencies.reduce((a, b) => a + b, 0) / (latencies.length || 1)
  const overallRate = totalPass / totalCases

  const rows = [
    ['Single-Hop Recall@3', `${singlePass}/10 (MRR ${singleMrr.toFixed(3)})`, singlePass >= 9 ? 'PASS' : 'FAIL'],
    ['Semantic (baseline off)', `${semBasePass}/10 (${semBasePass * 10}%)`, 'info'],
    ['Semantic (bridge on)', `${semOnPass}/10 (MRR ${semOnMrr.toFixed(3)}, +${(semOnPass - semBasePass) * 10}%)`, semOnPass >= 9 && semOnPass > semBasePass ? 'PASS' : 'FAIL'],
    ['Temporal asOf Acc', `${tempPass}/10 (${tempPass * 10}%)`, tempPass === 10 ? 'PASS' : 'FAIL'],
    ['Knowledge Update/Trace', `${updatePass}/10 (${updatePass * 10}%)`, updatePass === 10 ? 'PASS' : 'FAIL'],
    ['Privacy Isolation', `${privPass}/5 (leaked=${leaked})`, leaked === 0 ? 'PASS' : 'FAIL'],
    ['Abstention Accuracy', `${abstPass}/5 (${abstPass * 20}%)`, abstPass === 5 ? 'PASS' : 'FAIL'],
    ['Overall (50 cases)', `${totalPass}/50 (${(overallRate * 100).toFixed(1)}%, avg ${avgMs.toFixed(2)}ms)`, overallRate >= 0.92 ? 'PASS' : 'FAIL'],
  ]

  console.log('\nfathom-memory · LoCoMo-ZH 50 题基准评测')
  console.log('─'.repeat(66))
  for (const [k, v, stLabel] of rows) {
    console.log(`${k.padEnd(25)} ${v.padEnd(32)} [${stLabel}]`)
  }
  console.log('─'.repeat(66))
  if (semMisses.length) {
    console.log('Semantic misses:')
    for (const m of semMisses) console.log('  -', m)
  }

  if (rows.some((r) => r[2] === 'FAIL')) exitCode = 1
} finally {
  store.close()
  try { rmSync(evalDir, { recursive: true, force: true }) } catch {}
}

process.exit(exitCode)
