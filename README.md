# fathom-memory

零依赖 Node.js SQLite（`node:sqlite`）长期陪伴记忆系统：记事、想起、时间切片回溯、每日整理、遗忘与记忆星图。

不是又一个「向量库 + RAG」的封装。它要解决的问题是：**一个每天和人聊天、会忘事、会记错、会被纠正的存在，怎么让自己的记忆在模型换代之后仍然是同一份。**

## 里面有什么

- **记事**：从聊天里挑值得记的，写成一条条记忆，带来源、时间、置信度
- **想起**：检索时按相关度、重要度、情绪、最近使用一起算，不是单纯算余弦相似度
- **每日整理**：把当天的流水整理进长期记忆，提炼成「下次用得上的判断」，而不是流水账
- **小档案**：每个人一份，记称呼、关系、相处经验、说话方式
- **遗忘**：置信度低的不硬留，被推翻的留墓碑（tombstone），不静默消失
- **记忆星图与双时态关系**：把记忆建成一张三维图，按亮度表示活跃度；关系边支持 `validFrom`/`validUntil`/`supersededBy` 与 `asOf` 历史回溯
- **SQLite FTS5 + 滚动备份**：Schema 2 内置 `items_fts`（`trigram`）全文索引（老库自动无损迁移），默认保留 7 天按日滚动 JSON 快照备份
- **零依赖 MCP Server**：内置标准 stdio JSON-RPC 2.0 入口（`bin/mcp-server.mjs`），Claude Desktop / Cursor / Antigravity 可直接接入

## 文件结构

```
src/
├── features/
│   ├── memory.js            # 核心：索引构建、召回排序、整理流程与 Store API
│   ├── memory-text.js       # 纯函数：切词、冲突判定、日期有效期、时间窗与命令解析
│   ├── memory-parse.js      # 纯函数：模型 JSON 容错解析、关系归一化与压缩分簇
│   ├── memory-store.js      # 持久化：SQLite Schema 2、FTS5 全文索引与 7 天滚动备份
│   ├── memory-vector.js     # 向量索引（可选后端）
│   ├── memory-vector-local.js
│   ├── vector-embed.js      # 本地 embedding
│   ├── vector-store.js
│   ├── memory-graph.js      # 星图：建边、布局、亮度（纯函数）
│   ├── memory-rules.js      # 事实分层与有效期规则
│   └── rerank.js            # 重排
├── mcp/server.js            # 零依赖 MCP JSON-RPC 2.0 stdio 服务实现
├── modules/memory/index.js  # 模块入口：把记忆接到宿主上（工具、面板、每日整理）
├── core/                    # 宿主接口：存储、模型调用、文本、峰谷
├── persona/personas.js      # 识别「她自己」的名字（避免把自述当别人的事）
├── chat/faces.js            # 表情表（记忆里会引用）
└── tools/tools.js           # 工具定义
bin/
└── mcp-server.mjs           # MCP Server 可执行入口
types/
├── index.d.ts               # 主入口 TypeScript 类型声明
└── graph.d.ts               # 星图模块 TypeScript 类型声明
eval/
├── cases.json               # 离线检索评测集
└── run-eval.mjs             # 评测脚本（Hit@1 / Recall@3 / MRR / 时序 / 隐私 / 双时态 / FTS5）
```

## 接到别的宿主

记忆核心不认 DSH，只认 `createMemoryStore()` 的几个入参。宿主需要提供的东西就下面这些：

**模型**（只有整理、提炼、小档案会用到）
```js
dsh.llm.stream(params)   // 返回异步可迭代，每片是
                         // { type: 'text-delta', text }
                         // { type: 'usage', usage }
                         // { type: 'finish', reason: { kind } }
```
`getConfig().model` 里写了 `{ provider, model }` 就用它，没写才去问 `dsh.get('agentDefaultModel')`。

**聊天流水**（每日整理从这里提炼）
```js
hub.chatLogDays()        // → ['2026-11-30', '2026-12-01']
hub.chatLogOf(day)       // → [{ chatId, kind, who, uid, text, t }]
                         // kind === 'chat' 才算聊天；who === 'bot' 是她说的话，只作上下文、不作事实来源
hub.speakersOf(sessionId) // 群聊里当前谁在说话（可选）
```

**配置**：`getConfig()` 返回普通对象，必填项见下。

**日志**：`log.info / log.warn / log.debug`。

`core/` 下五个文件（`llm.js`、`offpeak.js`、`store.js`、`text.js`、`usage.js`）是照着 DSH 写的现成实现，换宿主时替换它们即可，`features/` 不动。

### 最少要配的几项

```js
{
  ownerQQ: '10001',        // 主人，必填
  botQQ: '10002',          // 她自己，用来把她的话排除出事实来源
  model: { provider, model },
  memory: {
    enabled: true,
    recallCount: 6,        // 可选，未配置时默认 6；显式设为 0 才会关闭直接召回
    recallTotal: 12,
    assoc: { recall: 2 },  // 联想条数，不配就没有联想
  },
}
```

**关于 `recallCount`**：未配置（`undefined`/`null`/`''`）时默认取 `6`；只有显式设为 `0` 时 `recall()` 与 `recallHint()` 才会返回空。接入新宿主后建议先跑 `npm run check` 与 `npm run eval`。

## MCP Server 一键接入（v0.2.0）

内置零依赖 stdio MCP Server，暴露 10 个工具：`memory_add` / `memory_recall` / `memory_update` / `memory_remove` / `memory_restore` / `memory_history` / `memory_expand` / `memory_list` / `memory_stats` / `memory_backup`。

```json
{
  "mcpServers": {
    "fathom-memory": {
      "command": "node",
      "args": ["/path/to/fathom-memory/bin/mcp-server.mjs"],
      "env": {
        "FATHOM_MEMORY_DATA_DIR": "/path/to/memory-data"
      }
    }
  }
}
```

## 测试、评测与类型声明

- **自动化测试**（零依赖，使用 Node 内置 `node:test`）：`npm test`
- **检索质量基准评测**（Hit@1 / Recall@3 / MRR / 时序回溯 / 隐私隔离 / 生命周期 / 双时态关系 / FTS5 延迟）：`npm run eval`
- **启动 MCP Server**：`npm run mcp`
- **TypeScript 类型声明**：内置 `types/index.d.ts` 与 `types/graph.d.ts`（已通过 `package.json` 的 `types` / `exports` 导出）
- **数据目录**：默认 `~/.dsh/plugins-data/fathom-memory`，可用 `FATHOM_MEMORY_DATA_DIR` 覆盖（兼容旧变量 `AURABOT_DATA_DIR`）
- **接口体检与示例**：`npm run check`、`npm run demo`、`npm run demo:host`、`npm run demo:asof`
- **释放句柄**：不再使用 store 时可调用 `store.close()` 主动关闭 SQLite 连接
- **可选本地向量**：将 `model_int8.onnx` 与 `vocab.txt` 放入 `<dataDir>/models/` 并安装可选依赖 `onnxruntime-node` 后生效；未安装时自动降级为关键词检索，不影响核心功能。

## 怎么读

入口是 `src/features/memory.js` 的 `createMemoryStore()`，返回的对象上有：

`add` / `addEvent` / `recall` / `list` / `contextFor` / `topicScore` / `consolidate`

数据落在 `memory.sqlite`（Node 内置 `node:sqlite`，无外部依赖），同时维护一份可读的 `memories.json` 快照。被推翻的记忆不删，标 `supersededBy` 留在库里，不参与召回但能 `restore`。

完整的接入步骤、配置表和 API 速查在 **[USAGE.md](USAGE.md)**。

`src/modules/memory/index.js` 是接线示例：怎么把记忆挂到聊天循环、每日整理和面板上。

## 跑起来看看

四个脚本，从小到大：

```bash
node examples/demo.mjs          # 记事 + 想起，不接任何宿主
node examples/host-demo.mjs     # 造两天聊天流水 + 假模型，跑通「每日整理」
node examples/asof-history.mjs  # 按日期回忆 + 变更留痕
node examples/api-check.mjs     # 把对外接口挨个点一遍，接新宿主前先跑这个
```

`demo.mjs` 往 `examples/data/` 里的 `memory.sqlite` 记两条，按相关度召回，再列出来，连跑两次不会重复记。

`host-demo.mjs` 造一段「我妈下周三生日，想买按摩椅」的聊天，让整理把它变成一条带时间、带档位的长期记忆；再跑一次是 0 条新增。

`api-check.mjs` 输出长这样，19 项全过才说明这个宿主接对了：

```
  ok   list               → 1
  ok   recall             → 1
  ok   recallHint         → 97
  ok   metaAll            → 1
  ok   personaGraph       → 114
  ...
通过 19，失败 0
```

## 定位说明

fathom-memory 只专注记忆子系统本身（存储、检索、时间切片、整理、遗忘、星图），不绑定 QQ 接入、语音、表情或其他宿主业务模块，通过 `createMemoryStore()` 即可嵌入任意 Node.js 项目。

## License

MIT
