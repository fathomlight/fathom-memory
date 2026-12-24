// 完整一点的示例：造两天的聊天流水 + 一个假模型，把「每日整理」这条路跑通。
// 运行：node examples/host-demo.mjs

import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
process.env.FATHOM_MEMORY_DATA_DIR = join(here, 'data-host')

const { createMemoryStore } = await import('../src/features/memory.js')
const { OWNER, BOT, groupLogs, stubHub, stubLlm, stubConfig, verboseLog } = await import('./host-stub.mjs')

// ---- 假聊天流水：两天，主人私聊 ----
const t0 = Date.parse('2026-11-30T21:10:00+08:00')
const t1 = Date.parse('2026-12-01T20:05:00+08:00')
const days = [
  ['2026-11-30', `private:${OWNER}`, '主人', OWNER, '我妈下周三生日，想给她买个按摩椅，预算三千左右', t0],
  ['2026-11-30', `private:${OWNER}`, 'bot', BOT, '三千够买台不错的了', t0 + 60000],
  ['2026-12-01', `private:${OWNER}`, '主人', OWNER, '最近胃不好，辣的先别给我推', t1],
  ['2026-12-01', `private:${OWNER}`, 'bot', BOT, '知道了，这两天清淡点', t1 + 45000],
]
const logs = groupLogs(days.map(([day, chatId, who, uid, text, t]) => ({ day, chatId, who, uid, text, t })))

// ---- 假模型：只认提取记忆那一条提示词，其余返回空 ----
const llm = stubLlm((system) => {
  if (system.includes('整理长期记忆')) {
    return JSON.stringify({
      facts: [
        { op: 'add', text: '主人的妈妈下周三（12月9日）生日，打算送按摩椅，预算三千左右', about: '', about_qq: '', speaker: OWNER, status: 'fact', importance: 0.7, tier: 2, said: '11-30 21:10' },
        { op: 'add', text: '主人最近胃不好，这段时间不吃辣的', about: '', about_qq: OWNER, speaker: OWNER, status: 'fact', importance: 0.6, tier: 3, said: '12-01 20:05' },
      ],
    })
  }
  if (system.includes('回顾')) return '她这两天交代的事都记下了，语气平和，没催。'
  return '{"facts":[]}'
})

const cfg = stubConfig()
const store = createMemoryStore({
  dsh: { llm },
  getConfig: () => cfg,
  setConfig: () => {},
  hub: stubHub(logs),
  log: verboseLog,
  fetchImpl: fetch,
})

console.log('=== consolidate（含今天） ===')
const r = await store.consolidate({ includeToday: true })
console.log('结果：', JSON.stringify(r))

console.log('\n=== 整理后记得的事 ===')
for (const m of store.list('').slice(-8)) {
  console.log(`- [${m.kind}/${m.tier || '—'}] ${m.text}${m.about ? `（关于 ${m.about}）` : ''}`)
}

console.log('\n=== 再跑一次（应无新增） ===')
const r2 = await store.consolidate({ includeToday: true })
console.log('结果：', JSON.stringify(r2), '| 总数：', store.list('').length)

console.log('\n=== 想起一件事 ===')
const hint = store.recallHint({ kind: 'private', userId: OWNER, nickname: '主人' }, '生日送什么好')
console.log(hint || '（没想起什么）')
