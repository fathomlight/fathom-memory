# 使用指南

这份文档讲**怎么接入、怎么配置、怎么运维**。设计思路、对比与评测分数见 [README](README.md)。

**目录**

- [1. 五分钟上手](#1-五分钟上手)
- [2. 能做什么，不能做什么](#2-能做什么不能做什么)
- [3. 接自己的宿主](#3-接自己的宿主)
- [4. MCP Server 工具速查](#4-mcp-server-工具速查)
- [5. 配置与可选向量升级](#5-配置与可选向量升级)
- [6. API 速查](#6-api-速查)
- [7. 一条记忆的一生](#7-一条记忆的一生)
- [8. 数据文件与滚动备份](#8-数据文件与滚动备份)
- [9. 常见问题](#9-常见问题)

---

## 1. 五分钟上手

只要 Node ≥ 22.13，不需要装任何依赖：

```bash
git clone https://github.com/fathomlight/fathom-memory.git
cd fathom-memory

npm test                        # 22 项单元测试
npm run eval:stress             # 1,000 条高噪音盲测压测（含 OOV 短板与 P50/P95 延迟）
npm run eval                    # 8 项核心回归与 FTS5 评测
npm run eval:locomo             # 自建 50 题中文功能回归集（非官方 LoCoMo 全量集）
npm run vector:doctor           # 检索引擎与可选向量环境体检
node examples/demo.mjs          # 记事 + 想起
node examples/host-demo.mjs     # 造聊天流水，跑「每日整理」
node examples/asof-history.mjs  # 按日期回忆 + 变更留痕
node examples/api-check.mjs     # 19 项接口体检，失败退出码 1
```

这些脚本都不联网、不调真模型，数据落在 `examples/data*` 下，删掉就重来。

`demo.mjs` 是最小可用骨架：建 store、记两条、按相关度取回。要接到自己的项目，从这里改。

---

## 2. 能做什么，不能做什么

**能**

- 从聊天流水里提炼长期事实（谁、什么、什么时候、还对不对）
- 按相关度 + 重要度 + 时间 + 联想一起排序召回，不是纯余弦
- 每轮聊天按关键词注入相关记忆；常驻段放相处经验、说话方式
- 被人推翻的事实打墓碑，不静默消失；容量满了淘汰最弱的
- 把记忆画成星图（亮度 = 活跃度衰减）

**不能**

- 它不接 QQ、不发消息、不做特定平台人格——那是上层宿主应用的事
- 它不提供 HTTP 服务，没有自带数据库进程（用 Node 内置 `node:sqlite`）
- 向量检索要额外的 embedding 服务，没配就只走关键词，能用，只是联想弱

---

## 3. 接自己的宿主

### 3.1 最小接入（三步）

```js
import { createMemoryStore } from 'fathom-memory'

const cfg = {
  ownerQQ: '10001',
  botQQ: '10002',
  memory: { enabled: true, recallCount: 6, recallTotal: 12, assoc: { recall: 2 } },
}

const store = createMemoryStore({
  dsh: {},                    // 用不到模型时可以给空对象
  getConfig: () => cfg,
  setConfig: () => {},
  hub: {},                    // 不从聊天流水整理时可以给空对象
  log: console,
  fetchImpl: fetch,
})

store.add({ text: '小明喜欢吃辣', about: '10003', aboutName: '小明', importance: 0.6 })
const hits = store.recall('小明 口味', { limit: 5 })   // → [{ it, score }, ...]
```

到这一步，记事、检索、列表、去重、遗忘、星图都已经能用。

### 3.2 完整接入（要「每日整理」才算完整）

补两样东西：

**模型**——实现 `dsh.llm.stream(params)`：

```js
const dsh = {
  llm: {
    async *stream(params) {
      // params: { system, messages, maxTokens, temperature, sessionId, ... }
      // messages[0].content 是 [{ type:'text', text }, ...]
      yield { type: 'text-delta', text: '模型输出的一段' }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } }
      yield { type: 'finish', reason: { kind: 'stop' } }   // 出错时 kind: 'error'
    },
  },
}
```

**聊天流水**——实现 `hub` 的两个方法：

```js
const hub = {
  chatLogDays: () => ['2026-11-30', '2026-12-01'],
  chatLogOf: (day) => [
    { chatId: 'private:10001', kind: 'chat', who: '主人', uid: '10001', text: '我妈下周三生日', t: 1732972200000 },
    { chatId: 'private:10001', kind: 'chat', who: 'bot',  uid: '10002', text: '记下了', t: 1732972260000 },
  ],
  refreshFriends: async () => {},   // 可选
  speakersOf: (sessionId) => [],    // 群聊才需要
}
```

行里的 `who === 'bot'`（或 `uid === botQQ`）表示是她自己说的话——只作上下文，**不会被当成事实来源**。这条规则在整理时强制生效，不是靠提示词。

然后：

```js
await store.consolidate({ includeToday: true })
// → { ok: true, added: 3, insights: 0, days: 2, forgot: 0, ... }
```

### 3.3 契约速查

| 宿主提供 | 形状 | 用途 |
|---|---|---|
| `dsh.llm.stream(params)` | 异步迭代：`text-delta` / `usage` / `finish` | 提炼、小档案、压缩 |
| `dsh.get('agentDefaultModel')` | `{ currentSelection() → { provider, model } }` | 配置里没写模型时的兜底 |
| `dsh.attachments.admitPromptContent(content)` | 把图片登记成附件块 | 只有看图的调用需要 |
| `hub.chatLogDays()` | `string[]`（`YYYY-MM-DD`） | 整理范围 |
| `hub.chatLogOf(day)` | 行数组，见上 | 整理原料 |
| `getConfig()` | 普通对象，见第 4 节 | 全部行为开关 |
| `log.info/warn/debug` | 函数 | 排错靠它 |
| `fetchImpl` | `fetch` 兼容 | 在线向量 / 重排 |

---

## 4. MCP Server 工具速查

启动方式：`npm run mcp`（或直接 `node bin/mcp-server.mjs`）。环境变量支持 `FATHOM_MEMORY_DATA_DIR`（数据目录）、`FATHOM_MEMORY_OWNER_ID`（默认 `owner`）、`FATHOM_MEMORY_BOT_ID`（默认 `assistant`）。所有日志严格输出到 `stderr`，保证 `stdout` 为纯净 JSON-RPC 2.0 流。

| 工具名 | 必填参数 | 说明 |
|---|---|---|
| `memory_add` | `text` | 写入一条记忆（支持 `about` / `aboutName` / `tags` / `importance` / `tier` / `validFrom` / `validUntil`） |
| `memory_recall` | `query` | 混合召回（支持 `limit` / `asOf` / `about` / `where` 隐私视角） |
| `memory_update` | `id` | 更新记忆内容或有效期，旧文本自动保留在 `history().revisions` |
| `memory_remove` | `id` | 删除指定记忆 |
| `memory_restore` | `id` | 从墓碑状态恢复记忆 |
| `memory_history` | `id` | 查看修订历史、有效期与 `supersededBy` |
| `memory_expand` | `id` | 将压缩后的印象或摘要（`gist`）还原为原文列表 |
| `memory_list` | — | 按关键词或默认列出记忆条目（支持 `filter` / `limit`） |
| `memory_stats` | — | 查看条数、SQLite Schema / FTS5 状态与滚动备份数量 |
| `memory_backup` | — | 手动创建按日滚动 JSON 备份（支持 `force` / `maxDays`） |
| `memory_export` | — | 导出记忆为 `markdown` 或 `jsonl`（支持 `format` / `includeOutdated`） |
| `memory_conflicts` | — | 审计未解决冲突（`conflictWith`）与被取代条目（`supersededBy`） |
| `memory_vector_sync` | — | 同步已存记忆至已配置的向量索引（Ollama / OpenAI / SiliconFlow / ONNX） |

> 零配置向量自动识别（MCP Server）：设置 `FATHOM_EMBED_URL`、`OLLAMA_HOST`、`OPENAI_API_KEY` 或 `SILICONFLOW_API_KEY` 任一环境变量，`bin/mcp-server.mjs` 将自动启用远程向量召回（日志仅写入 `stderr`）。

---

## 5. 配置与可选向量升级

### 5.1 必填

```js
{
  ownerQQ: '10001',   // 主人。不填：私聊权限、主人私事不外溢都失效
  botQQ: '10002',     // 她自己。不填：她自己的话可能被当成事实记下来
  memory: { enabled: true },
}
```

### 5.2 记忆模块常用项

| 键 | 默认 | 说明 |
|---|---|---|
| `recallCount` | `6` | 每轮直接命中的上限。未配置时默认 `6`；显式设为 `0` 时关闭直接召回 |
| `recallTotal` | `0` | 直接 + 联想合起来的上限，`0` = 不限 |
| `semanticExpand` | `true` | 是否开启零依赖离线语义概念桥接（30 个生活概念簇） |
| `autoBackup` | `true` | 是否在 `consolidate()` 完成后自动写入当日滚动备份（保留 7 天） |
| `assoc.recall` | `0` | 联想条数，不配就没有联想 |
| `recallMode` | `'always'` | 设 `'trigger'` 时只在 `recallTriggers` 命中或问过去的事时才召回 |
| `dailyConsolidate` | `true` | 每日整理总开关 |
| `extractDailyBatches` | `24` | 每天最多提炼多少批（每批 ≤ 80 行），按流水行数自动放大到 3 倍 |
| `tierDays` | `{}` | 事实档位有效期（天）。空 = 用内置默认 |
| `capacity` | `{}` | 各类记忆容量上限 |
| `residentMaxChars` | `1200` | 常驻上下文（相处经验、说话方式）的字数上限 |
| `followUp` | `true` | 是否自动安排「过几天问一句」 |

### 5.3 一个能跑的完整样例

见 `examples/host-stub.mjs` 里的 `stubConfig()`，直接抄。

### 5.4 可选向量模型（远程 / 本地 ONNX）

先运行 `npm run vector:doctor` 检查状态。未配置时系统自动走 `BM25 + FTS5 + 语义概念桥接`；需要深度语义召回时：

- **远程 OpenAI 兼容接口**：
  ```js
  memory: {
    enabled: true,
    vector: { enabled: true, mode: 'remote', baseUrl: 'https://api.example.com/v1', apiKey: '...', model: 'BAAI/bge-m3' },
  }
  ```
- **本地离线 ONNX**：`npm i onnxruntime-node`，把 `bge-small` 的 `model_int8.onnx` 与 `vocab.txt` 放进 `<dataDir>/models/`，然后设置 `memory.vector.mode = 'local'`。

---

## 6. API 速查

### 写入

```js
store.add({
  text,                 // 一句话，主语写清楚
  about, aboutName,     // 关于谁的 QQ / 名字
  tags, importance,     // 0~1
  source,               // 'tool' | 'event' | 'panel' | 'import' ...
  kind,                 // 'seen'（看过的）| 'gist' | 'fact' ...
  tier,                 // 事实档位，见下表；不填按规则推断
  validFrom, validUntil,// 事实有效期，'YYYY-MM-DD'
  speaker, status,      // fact / hearsay / guess
  confidence,
})
store.addEvent({ text, tags, importance })   // 经历类，自动加「经历」标签
store.update(id, patch)                      // → { ok, message }
store.remove(id)                             // 删
store.restore(id)                            // 从墓碑恢复
store.exportMarkdown({ includeOutdated })    // Obsidian/Git 友好 Markdown 导出
store.exportJsonl({ includeOutdated })       // 无损 JSONL 导出
store.importJsonl(jsonlText, { dedupe })     // 安全导入（自动去重并报告解析错误）
store.conflicts()                            // 审计 conflictWith 与 supersededBy
store.flush()                                // 立即刷盘防抖中的 touch 与 recallLog
```

档位（`tier`）是保留期，不是重要度——编号是历史沿革，别按大小理解：

| tier | 含义 | 默认保留 |
|---|---|---|
| 4 | 短暂 | 1 天 |
| 1 | 琐碎 | 7 天 |
| 5 | 小事 | 15 天 |
| 2 | 一般 | 30 天 |
| 3 | 重要 | 90 天 |
| 0 | 永久 | 不自动到期 |

`tierDays` 可以覆盖天数。压缩会保护 tier 3 和 importance ≥ 0.75 的条目，不管是哪个编号。

### 读取与召回

```js
store.recall(query, { limit, about, onlyAbout, requireAbout, where, context, period, asOf })
// → [{ it, score, assocOf? }, ...]
store.recallAsync(query, opts)               // 走向量 + 重排的版本
store.list('')                               // 全部（筛选条件传 prepare 认识的结构）
store.page('', { limit: 60, offset: 0 })     // 分页
```

**按日期回忆**：`asOf` 传一个日期，就站在那一天看记忆——当时还没发生的不出现，当时已经失效的会出现。

```js
store.recall('减脂 主食', { asOf: '2026-10-15' })   // 回到十月，那时她还在减脂
store.recall('减脂 主食', { asOf: '2026-11-20' })   // 十一月，已经是「恢复正常吃饭」那条
```

不传就是现在。过期、作废、「去年/上个月」这类相对时间窗，都以 `asOf` 为基准。

### 每轮聊天用这两个

```js
store.recallHint(chat, queryText, prevText, sessionId, speakers)
// → 字符串，贴进当轮用户消息。chat: { kind:'private', userId, chatId, nickname }
//   | { kind:'group', groupId, chatId }
store.contextFor(chat, sessionId)
// → 字符串，常驻系统提示（相处经验、说话方式、最近做过的事）
```

两者分工：`recallHint` 放「相关的那几条」，每轮变；`contextFor` 放「一直都在的」，变化少。别合并——合并会让系统提示每轮都变，缓存全失效。

### 整理

```js
store.consolidate({ includeToday: false })   // → { ok, added, insights, days, forgot, profiles, compressed }
store.tick()                                 // 定时器里调，到点自动整理
store.lastConsolidate()                      // 上一次整理的结果
```

### 人物与星图

```js
store.profiles()                             // 有档案的人
store.personaOverview()                      // 人物总览
store.personaGraph({ asOf, includeHistory }) // 星图：节点 + 双时态关系边（支持按日期回溯与查看历史边）
store.saveRelation({ subj, subjQq, pred, obj, objQq, validFrom, validUntil }) // 更新关系时旧边自动标记 validUntil/supersededBy
store.ftsSearch(query, { limit })            // SQLite FTS5 trigram 全文检索
store.backup({ force, maxDays })             // 手动触发按日滚动快照备份（默认保留 7 天）
store.backups()                              // 列出 <dataDir>/backups/ 下现有备份
store.metaAll()                              // 每条记忆的亮度参数（tau / tier / lastHit）
store.insights()                             // 相处经验
store.setInsights(key, list)
```

### 运维

```js
store.vectorStatus() / vectorTest() / vectorSync() / vectorReset()
store.buildAssoc()                           // 重建联想边
store.topicScore(text)
store.history(id)                            // 一条记忆的来龙去脉
store.expand(id)                             // 长期印象的原文 / 某条被并进了哪条印象
store.compressDetails() / store.compressOld() // 手动跑一次压缩（整理时本来也会跑）
```

**查一条记忆的过去**

```js
store.history('7e7d3f44')
// → { id, text, about, tier, importance,
//     validFrom, validUntil, supersededBy, invalidAt,
//     revisions: [{ text: '改之前是怎么说的', at }] }
```

`update()` 改说法时会把旧文本留进 `revisions`，最多三条；整理时模型改写的也一样留。想知道「这条当初到底是怎么说的」，查这里。

**翻出被压缩的原文**

```js
store.expand('3b9e01ac')
// → [{ id, text: '主人周三要做手术，提前一天禁食', at, validFrom, validUntil }, ...]
```

整理会把一簇旧事压成一条印象，原件标成失效、不再参与召回。`expand` 传印象 id → 返回被它概括的那几条原话；传一条被压条目的 id → 返回它被并进了哪条印象。旧事实被压成摘要（gist）的那条路会把原件删掉，所以压缩时原文一起存在 `originTexts` 里，传 gist 的 id 也能翻回来。压缩只概括不备份，具体日期和数字本来就在概括里丢了，原文只能从这儿拿。

---

## 7. 一条记忆的一生

```
聊天流水
  ↓ consolidate 抽一批（≤80 行）
模型提炼 → JSON { facts:[...] }
  ↓ 过滤：来源授权 / 人是否在场 / 是不是她自己的话 / 是否重复
入库 memory.sqlite（带 id、时间、档位、置信度）
  ↓
平时：recallHint 每轮取几条注入；contextFor 常驻
  ↓
被纠正 → update 修订；被推翻 → 打墓碑（tombstones）+ 新事实
  ↓
档位到期 / 容量满 / 长期不用 → 遗忘（墓碑可恢复）
```

关键点：**墓碑不是删除**。被推翻的事还在库里，只是不再参与召回；`restore` 能拉回来。

压缩也不是。细碎的旧事会被并成一条「长期印象」，原件标失效但留着，`expand(印象id)` 能翻回原话；旧事实压成摘要时原件会删，但原文跟着摘要存进 `originTexts`，`expand(gistId)` 一样能翻。重要度高（默认 ≥ 0.75）或档位是「重要」（tier 3）的条目不参与压缩——「周三要做手术」这种不该被概括成「身体不太好」，宁可让它占着位置。

---

## 8. 数据文件与滚动备份

默认目录 `~/.dsh/plugins-data/fathom-memory`，可用 `FATHOM_MEMORY_DATA_DIR` 改（兼容旧变量 `AURABOT_DATA_DIR`）。

| 文件 | 作用 |
|---|---|
| `memory.sqlite` (+`-wal`/`-shm`) | 主库。Node 内置 `node:sqlite`，无外部依赖 |
| `memories.json` | 可读快照 / 回退。SQLite 打不开时自动降级到这里 |
| `memory-json-fallback.json` | 降级原因记录 |
| `recall-log.json` | 最近若干轮的召回记录（面板「她想起了什么」用） |
| `backups/memory-YYYY-MM-DD.json` | 自动按日滚动的快照备份（默认保留最近 7 天，整理完成后自动触发） |
| `personas/` | 人物档案缓存 |

`memory.sqlite` 是二进制，别用编辑器改；要看内容用 `store.list('')` 或读 `memories.json` 快照。

---

## 9. 常见问题

**记忆存进去了，聊天时从来不提**
检查是否把 `recallCount` 显式设成了 `0`（未配置时默认 `6`），或 `memory.enabled` 是否为 `false`。

**`contextFor` 返回空字符串**
正常。它只放常驻段（相处经验、说话方式、最近做过的事），新库什么都没有。相关记忆走 `recallHint`。

**`consolidate` 跑完 `added: 0`**
三种可能：流水里没有新行（进度已记录）；模型没返回合法 JSON（看 `log.warn`）；返回的事实全被过滤了（来源不对、人不在场、是她说的话）。加 `log` 打出来看。

**整理一直没触发**
`dailyConsolidate` 关了，或者 `tick()` 没被定时器调用。`consolidate()` 本身不会自己跑。

**想换向量模型**
`memory-vector*.js` 有三种后端。改配置里的检索方式，再用 `vectorReset()` + `vectorSync()` 重建索引。没配就只走关键词，不影响其他功能。

**同一条事记了两遍**
核心自带去重（文本相似度 + 标签签名），但阈值不是 1.0。真重复了用 `update` 合并成一条，或者 `remove` 掉。

**能跑在 Windows 上吗**
能，`node:sqlite` 是 Node 自带的，和平台无关。文件写入是先写临时文件再改名，断电不会写坏主库。

