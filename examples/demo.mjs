// 最小示例：不接任何宿主，直接用本地 JSON 文件记事和想起。
// 运行：node examples/demo.mjs

import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
process.env.FATHOM_MEMORY_DATA_DIR = process.env.FATHOM_MEMORY_DATA_DIR || join(here, 'data')

const { createMemoryStore } = await import('../src/features/memory.js')
const { stubConfig, quietLog } = await import('./host-stub.mjs')

const cfg = stubConfig()

const store = createMemoryStore({
  dsh: {},              // 示例里不用 DSH 的会话能力
  getConfig: () => cfg,
  setConfig: () => {},
  hub: {},              // 不需要聊天流水
  log: quietLog,
  fetchImpl: fetch,     // 不配在线向量/重排时不会真的发请求
})

// 1) 记一条
store.addEvent({
  text: '今天把记忆系统抽出来单独跑通了，recall 能按相关度取回。',
  tags: ['记忆', '测试'],
  importance: 0.7,
  kind: 'seen',
})

// 2) 记一条关于人的
store.addEvent({
  text: '主人叫林舟，习惯在晚上折腾这些东西。',
  tags: ['主人', '习惯'],
  importance: 0.8,
  kind: 'seen',
})

// 3) 想起
const hits = store.recall('记忆系统 怎么跑', { limit: 3 })
console.log('\n=== recall("记忆系统 怎么跑") ===')
for (const h of hits) console.log('-', h.it?.text ?? h.text ?? '', '| score=', Number(h.score || 0).toFixed(3))

// 4) 列全部
const all = store.list('')
console.log(`\n=== list：共 ${all.length} 条 ===`)
for (const m of all.slice(-5)) console.log('-', m.text)

console.log('\n数据目录：', process.env.FATHOM_MEMORY_DATA_DIR, '（主库 memory.sqlite）')
