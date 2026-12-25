#!/usr/bin/env node
// fathom-memory 向量与检索引擎体检脚本（零依赖）。
// 运行：npm run vector:doctor

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from '../src/core/store.js'
import { CONCEPT_GROUPS } from '../src/features/memory-synonyms.js'
import { resolveVectorEnv } from '../src/features/memory-vector-env.js'

function parseNodeMajorMinor(ver) {
  const m = String(ver || '').replace(/^v/, '').match(/^(\d+)\.(\d+)/)
  return m ? [Number(m[1]), Number(m[2])] : [0, 0]
}

const [major, minor] = parseNodeMajorMinor(process.version)
const nodeOk = major > 22 || (major === 22 && minor >= 13)

let sqliteOk = false
let ftsOk = false
let dbSchema = null
const dir = dataDir()
const dbPath = join(dir, 'memory.sqlite')

try {
  const { DatabaseSync } = await import('node:sqlite')
  sqliteOk = true
  const mem = new DatabaseSync(':memory:')
  try {
    mem.exec("CREATE VIRTUAL TABLE t USING fts5(id UNINDEXED, content, tokenize = 'trigram')")
    ftsOk = true
  } catch {
    ftsOk = false
  } finally {
    mem.close()
  }
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      dbSchema = db.prepare('PRAGMA user_version').get()?.user_version ?? null
    } finally {
      db.close()
    }
  }
} catch {
  sqliteOk = false
}

let onnxInstalled = false
try {
  await import('onnxruntime-node')
  onnxInstalled = true
} catch {
  onnxInstalled = false
}

const modelsDir = join(dir, 'models')
const modelFile = join(modelsDir, 'model_int8.onnx')
const vocabFile = join(modelsDir, 'vocab.txt')
const hasModel = existsSync(modelFile)
const hasVocab = existsSync(vocabFile)
const envSource = process.env.FATHOM_MEMORY_DATA_DIR
  ? 'FATHOM_MEMORY_DATA_DIR'
  : process.env.AURABOT_DATA_DIR
    ? 'AURABOT_DATA_DIR (legacy)'
    : 'default (~/.dsh/plugins-data/fathom-memory)'

console.log('\nfathom-memory 检索引擎与向量环境体检')
console.log('─'.repeat(58))
console.log(`Node.js 版本           ${process.version}  [${nodeOk ? 'OK' : 'UPGRADE >=22.13'}]`)
console.log(`node:sqlite            ${sqliteOk ? '可用' : '不可用（降级 JSON）'}  [${sqliteOk ? 'OK' : 'WARN'}]`)
console.log(`SQLite FTS5 (trigram)  ${ftsOk ? '可用' : '不可用（仅 BM25）'}  [${ftsOk ? 'OK' : 'WARN'}]`)
console.log(`离线语义概念桥接       已内置（${CONCEPT_GROUPS.length} 个高频概念簇）  [OK]`)
console.log(`数据目录               ${dir}`)
console.log(`目录来源               ${envSource}`)
console.log(`主库状态               ${existsSync(dbPath) ? `memory.sqlite (schema v${dbSchema})` : '尚未创建（首次写入自动建库）'}`)
const envVector = resolveVectorEnv(process.env)
console.log('─'.repeat(58))
console.log('可选：环境变量自动识别远程向量（MCP 零配置）')
if (envVector) {
  console.log(`  已识别 Provider      ${envVector.provider} [OK]`)
  console.log(`  Base URL             ${envVector.baseUrl}`)
  console.log(`  Model                ${envVector.model}`)
} else {
  console.log('  未检测到             可设 OLLAMA_HOST / OPENAI_API_KEY / SILICONFLOW_API_KEY / FATHOM_EMBED_URL')
}
console.log('─'.repeat(58))
console.log('可选：本地 ONNX 向量检索')
console.log(`  onnxruntime-node     ${onnxInstalled ? '已安装 [OK]' : '未安装（可选）'}`)
console.log(`  模型文件 model_int8  ${hasModel ? '已就绪 [OK]' : `缺失 (${modelFile})`}`)
console.log(`  词表文件 vocab.txt   ${hasVocab ? '已就绪 [OK]' : `缺失 (${vocabFile})`}`)
console.log('─'.repeat(58))

if (onnxInstalled && hasModel && hasVocab) {
  console.log('结论：本地 ONNX 向量检索已完全就绪，可在配置中设置 memory.vector.mode = "local"。')
} else {
  console.log('结论：当前零依赖离线检索（BM25 + FTS5 + 语义概念桥接）已完全可用。')
  console.log('如需升级为深度向量语义召回，可二选一：')
  console.log('  1) 在线 Embedding（推荐）：配置 memory.vector = { enabled: true, mode: "remote", baseUrl, apiKey, model }')
  console.log('     兼容 OpenAI / SiliconFlow / DashScope / Ollama 等 /v1/embeddings 接口。')
  console.log(`  2) 本地 ONNX（离线）：执行 npm i onnxruntime-node，并将 bge-small 的 model_int8.onnx 与 vocab.txt 放入 ${modelsDir}`)
}
console.log('')
