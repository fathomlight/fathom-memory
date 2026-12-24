import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const tempDirs = []
function makeTempDir(prefix = 'fathom-v3-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})

describe('fathom-memory v0.3.0 模块化与语义桥接测试', () => {
  it('深度模块化：scoring/synonyms/persona/compress 导出与重导出一致', async () => {
    const scoring = await import('../src/features/memory-scoring.js')
    const synonyms = await import('../src/features/memory-synonyms.js')
    const persona = await import('../src/features/memory-persona.js')
    const compress = await import('../src/features/memory-compress.js')
    const main = await import('../src/features/memory.js')

    assert.equal(main.search, scoring.search)
    assert.equal(main.buildIndex, scoring.buildIndex)
    assert.equal(main.retention, scoring.retention)
    assert.equal(main.isRelationActiveAt, scoring.isRelationActiveAt)
    assert.equal(main.expandQueryTerms, synonyms.expandQueryTerms)
    assert.equal(main.CONCEPT_GROUPS, synonyms.CONCEPT_GROUPS)
    assert.equal(typeof persona.createPersonaService, 'function')
    assert.equal(typeof compress.createCompressionService, 'function')
  })

  it('离线语义概念桥接：同义泛化命中、精确匹配优先、支持关闭与无关词拒答', async () => {
    const dir = makeTempDir('fathom-syn-')
    process.env.FATHOM_MEMORY_DATA_DIR = dir
    const { createMemoryStore } = await import('../src/features/memory.js')
    const store = createMemoryStore({
      dsh: {},
      getConfig: () => ({ ownerQQ: '10001', botQQ: '10002', memory: { enabled: true } }),
      setConfig: () => {},
      hub: {},
      log: { info() {}, warn() {}, debug() {} },
    })
    try {
      store.add({ text: '主人最近胃不好，不吃辣的', about: '10001', importance: 0.8 })
      store.add({ text: '主人明确说过饮食忌口清单包括海鲜', about: '10001', importance: 0.7 })

      // 语义泛化开启：低重叠问句命中「胃不好，不吃辣」
      const hitsOn = store.recall('饮食有什么忌口', { limit: 5, semanticExpand: true })
      assert.ok(hitsOn.some((h) => h.it.text.includes('胃不好')))
      // 精确命中仍排在纯语义扩展前面
      assert.ok(hitsOn[0].it.text.includes('饮食忌口'))

      // 语义泛化关闭：仅命中包含字面词的条目
      const hitsOff = store.recall('饮食有什么忌口', { limit: 5, semanticExpand: false })
      assert.equal(hitsOff.some((h) => h.it.text.includes('胃不好')), false)

      // 无关问题拒答
      const miss = store.recall('南极企鹅科考船票', { limit: 5, semanticExpand: true })
      assert.equal(miss.length, 0)
    } finally {
      store.close()
    }
  })

  it('vector-doctor.mjs 体检脚本正常退出并输出关键状态', () => {
    const script = join(here, '..', 'scripts', 'vector-doctor.mjs')
    const out = execFileSync(process.execPath, [script], { encoding: 'utf8' })
    assert.ok(out.includes('node:sqlite'))
    assert.ok(out.includes('SQLite FTS5'))
    assert.ok(out.includes('离线语义概念桥接'))
  })
})
