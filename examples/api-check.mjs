// 接口体检：在假宿主上把对外接口挨个点一遍。
// 接新宿主之前先跑这个，哪一项抛错、哪一项是 0，一眼看到。
// 运行：node examples/api-check.mjs

import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
process.env.FATHOM_MEMORY_DATA_DIR = join(here, 'data-host')

const { createMemoryStore } = await import('../src/features/memory.js')
const { OWNER, BOT, groupLogs, stubHub, stubLlm, stubConfig, quietLog } = await import('./host-stub.mjs')

const t0 = Date.parse('2026-11-30T21:10:00+08:00')
const logs = groupLogs([
  { day: '2026-11-30', chatId: `private:${OWNER}`, who: '主人', uid: OWNER, text: '我妈下周三生日，想给她买个按摩椅，预算三千左右', t: t0 },
  { day: '2026-11-30', chatId: `private:${OWNER}`, who: 'bot', uid: BOT, text: '三千够买台不错的了', t: t0 + 60000 },
])

const llm = stubLlm((system) =>
  system.includes('整理长期记忆')
    ? JSON.stringify({ facts: [{ op: 'add', text: '主人的妈妈下周三生日，打算送按摩椅，预算三千左右', about: '', about_qq: '', speaker: OWNER, status: 'fact', importance: 0.7, tier: 2, said: '11-30 21:10' }] })
    : '好的')

const cfg = stubConfig()
const store = createMemoryStore({ dsh: { llm }, getConfig: () => cfg, setConfig: () => {}, hub: stubHub(logs), log: quietLog, fetchImpl: fetch })

await store.consolidate({ includeToday: true })

const p = { kind: 'private', userId: OWNER, nickname: '主人' }
const g = { kind: 'group', groupId: '20001', nickname: '' }

const checks = [
  ['list', () => store.list('').length],
  ['recall', () => store.recall('生日 按摩椅', { limit: 3 }).length],
  ['recallAsync', async () => (await store.recallAsync('生日 按摩椅', { limit: 3 })).length],
  ['recallHint', () => store.recallHint(p, '生日送什么好').length],
  ['contextFor', () => store.contextFor(p, 'session-1').length],
  ['recentContextFor', () => store.recentContextFor(p).length],
  ['speakerContextFor', () => store.speakerContextFor(g, 'session-1').length],
  ['topicScore', () => store.topicScore?.('生日') ?? 'n/a'],
  ['metaAll', () => store.metaAll().length],
  ['timeline', () => (store.timeline?.() || []).length],
  ['gists', () => (store.gists?.() || []).length],
  ['profiles', () => store.profiles().length],
  ['insights', () => store.insights().length],
  ['personaOverview', () => JSON.stringify(store.personaOverview?.() ?? null).length],
  ['personaGraph', () => JSON.stringify(store.personaGraph?.() ?? null).length],
  ['chats', () => (store.chats?.() || []).length],
  ['lastConsolidate', () => Boolean(store.lastConsolidate())],
  ['vectorStatus', () => store.vectorStatus().enabled],
  ['buildAssoc', () => { store.buildAssoc?.(); return 'ok' }],
]

let ok = 0
let bad = 0
for (const [name, fn] of checks) {
  try {
    const v = await fn()
    console.log(`  ok   ${name.padEnd(18)} → ${String(v).slice(0, 60)}`)
    ok++
  } catch (error) {
    console.log(`  FAIL ${name.padEnd(18)} → ${error.message}`)
    bad++
  }
}
console.log(`\n通过 ${ok}，失败 ${bad}`)

if (cfg.memory.recallCount === 0) {
  console.log('\n[WARN] memory.recallCount 显式设为 0 —— recallHint 将返回空字符串（未配置时默认 6）。')
}

process.exit(bad ? 1 : 0)
