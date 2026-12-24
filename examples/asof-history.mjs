// 验证两个新能力：按日期回忆（asOf）、查一条记忆的来龙去脉（history）。
// 运行：node examples/asof-history.mjs

import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
process.env.FATHOM_MEMORY_DATA_DIR = join(here, 'data-asof')

const { createMemoryStore } = await import('../src/features/memory.js')
const { OWNER, stubConfig, quietLog } = await import('./host-stub.mjs')

const cfg = stubConfig()
const store = createMemoryStore({
  dsh: {},
  getConfig: () => cfg,
  setConfig: () => {},
  hub: {},
  log: quietLog,
  fetchImpl: fetch,
})

// 一段有时限的经历：十月在减脂，十一月起恢复正常
const a = store.add({
  text: '十月在减脂，主食只吃粗粮，晚上不吃碳水',
  about: OWNER,
  aboutName: '主人',
  chatId: `private:${OWNER}`,
  importance: 0.6,
  validFrom: '2026-10-01',
  validUntil: '2026-11-01',
  kind: undefined,
})
const b = store.add({
  text: '十一月开始恢复正常吃饭，不再减脂',
  about: OWNER,
  aboutName: '主人',
  chatId: `private:${OWNER}`,
  importance: 0.6,
  validFrom: '2026-11-01',
})
console.log('写入：', a.id, b.id)

const show = (label, hits) => {
  console.log(`\n${label} → ${hits.length} 条`)
  for (const h of hits) console.log('  -', h.it?.text ?? h.text ?? '')
}

// 现在（12 月）问减脂：那条已经过期，不该出现
show('现在问「减脂 主食」', store.recall('减脂 主食', { limit: 5 }))

// 站在十月十五号问：那条正有效
show('站在 2026-10-15 问「减脂 主食」', store.recall('减脂 主食', { limit: 5, asOf: '2026-10-15' }))

// 站在十一月二十号问：应该是新的那条
show('站在 2026-11-20 问「减脂 主食」', store.recall('减脂 主食', { limit: 5, asOf: '2026-11-20' }))

// 诊断：关键词单独问能不能召回（判断是分词问题还是 asOf 问题）
show('现在问「不再减脂」（词面弱）', store.recall('不再减脂', { limit: 5 }))
show('现在问「正常吃饭」', store.recall('正常吃饭', { limit: 5 }))
show('现在问「十一月 恢复正常」', store.recall('十一月 恢复正常', { limit: 5 }))
show('站在 11-20 问「不再减脂」', store.recall('不再减脂', { limit: 5, asOf: '2026-11-20' }))
console.log('b.validFrom =', store.history(b.id)?.validFrom, '→', new Date(store.history(b.id)?.validFrom || 0).toISOString())

// 改一次，旧的进 history
console.log('\n===== 修订与来龙去脉 =====')
const u = store.update(a.id, { text: '十月在减脂，主食只吃粗粮（后来提前结束了）' })
console.log('update：', JSON.stringify(u))
const h = store.history(a.id)
console.log('history：')
console.log(JSON.stringify(h, null, 2))
