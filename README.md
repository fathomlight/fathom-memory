# fathom-memory

![Node >= 22.13](https://img.shields.io/badge/Node-%3E%3D22.13-339933?logo=node.js&logoColor=white)
![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![SQLite FTS5](https://img.shields.io/badge/SQLite-FTS5%20trigram-003B57?logo=sqlite&logoColor=white)
![MCP Ready](https://img.shields.io/badge/MCP-stdio%2013%20tools-6E56CF)
![License MIT](https://img.shields.io/badge/license-MIT-blue)

**零依赖 Node.js SQLite（`node:sqlite` + FTS5）长期陪伴记忆引擎。**

不是又一个“向量库 + RAG”套壳封装。它解决的核心问题是：**一个每天和人聊天、会忘事、会记错、会被纠正、还要守住社交边界的 AI，怎样在模型换代之后，依然拥有连贯、可回溯、有温度的同一份记忆。**

---

## 核心特性

- **零外部依赖**：仅需 Node.js ≥ 22.13，无需 Docker、Redis、Qdrant 或 Neo4j，开箱即用。
- **混合检索管线**：**倒排表（`postings`）+ BM25**（中文二元切词 + 中英混排子词）+ **SQLite FTS5（`trigram`）** + **离线语义概念桥接**（30 个高频生活概念簇）+ 可选向量检索 + RRF 倒数排名融合 + 多因子排序 + 多跳联想。
- **双时态回溯（`asOf`）**：事实与人物关系边均维护 `validFrom` / `validUntil` / `supersededBy`，随时站在任意历史日期回答“当时是怎么样的”。
- **拟人遗忘与沉淀**：6 档保留期、艾宾浩斯遗忘曲线、墓碑机制（不静默删除，支持 `restore()`）、修订留痕（`history()`）、旧细节压成长期印象并保留 `originTexts` 供 `expand()` 回溯原文。
- **社交隐私隔离**：严格区分主人私聊、第三方私聊与群聊可见性；内置规则/权限注入过滤（`looksLikeRuleMemory`），拒绝把他人指令或传话写入长期记忆。
- **高性能与可迁移存储**：SQLite Schema 2 持久化连接（WAL）+ **增量单行写入（`patchItems`）** + 异步防抖 `touch()` / `recallLog` + **7 天按日滚动快照备份** + **Obsidian/Git 友好 Markdown & JSONL 导入导出**与**冲突审计（`conflicts()`）**。
- **生态就绪**：内置 **零依赖 MCP Stdio Server**（13 个标准工具，支持自动识别 `OLLAMA_HOST` / `OPENAI_API_KEY` / `SILICONFLOW_API_KEY` / `FATHOM_EMBED_URL`）、**TypeScript `.d.ts` 类型声明**、**3D 记忆星图算法**与**矢量环境体检 CLI**（`npm run vector:doctor`）。

---

## 架构总览

```mermaid
flowchart LR
    A["聊天流水 / 工具写入 / 面板编辑"] --> B["认知来源与权限闸\n(observed / inferred / hearsay)"]
    B --> C["SQLite Schema 2 (WAL)\nitems / gists / kv / meta"]
    C --> D["FTS5 trigram 全文索引\n+ 7 天按日滚动备份"]
    Q["用户查询 / asOf 日期 / 场景范围"] --> E["多路召回\nBM25 + FTS5 + 语义概念桥接\n+ 可选向量 / 重排"]
    C --> E
    D --> E
    E --> F["RRF 融合 + 四因子排序\n+ 情绪色价 + 多跳联想"]
    F --> G["ESM SDK"]
    F --> H["MCP Stdio Server\n(10 tools)"]
    F --> I["3D 记忆星图\n(memory-graph.js)"]
```

---

## 与主流开源方案对比

| 维度 | **fathom-memory (v0.4.0)** | **Mem0** | **Zep / Graphiti** | **Letta (MemGPT)** | **常见 SQLite/JSON MCP** |
|---|---|---|---|---|---|
| **部署与依赖** | **0 外部依赖**（纯 Node 22 + `node:sqlite`） | 需向量库/图库 | 需 Neo4j/FalkorDB | 需 Postgres/后端服务 | 轻量 |
| **全文与离线检索** | **BM25 + FTS5 (trigram) + 概念桥接 + RRF** | 偏向量依赖 | BM25 + 向量 + 图 | 文本 + 向量 | 多为简单 `LIKE` |
| **双时态回溯 (`asOf`)** | **强**（事实 + 关系边双时态） | 弱 | **最强**（核心卖点） | 弱 | 几乎没有 |
| **拟人遗忘 / 压缩回溯** | **强**（遗忘曲线 / 墓碑 / `expand`） | 覆盖更新为主 | 边失效为主 | 上下文块分页 | 几乎没有 |
| **社交隐私隔离** | **强**（主人私聊 / 群聊 / 防注入） | 基础 `user_id` | 基础 group/session | 单用户为主 | 几乎没有 |
| **MCP 标准接入** | **内置**（13 个工具，自动识别 Ollama/OpenAI/SiliconFlow 向量） | 有 | 有 | 有 | 有（功能较浅） |
| **适用规模** | 单人 / 桌面助理 / 小型社群（千～数万条） | 企业多租户 / 百万级 | 企业级知识图谱 | 多 Agent 编排 | 个人轻量 |

> 定位取舍：不盲目堆砌重量级基础设施，专注做好**“零依赖本地化 + 中文长期陪伴记忆 + 双时态回溯 + 社交边界”**。

---

## 实测基准结果（诚实披露强项与边界）

以下数据均在 Node.js `v22.24.0`（Windows，**纯离线无向量模型**）下实测产出，全部脚本可一键复现。

### 1. 1,000 条高噪音盲测压测（`npm run eval:stress`，推荐参考）

向数据库灌入 **1,000 条日常中文记忆**（含 10 条高相似干扰项），**刻意不针对盲测题调优词表**，如实暴露离线模式下的召回能力、耗时与短板：

| 评测维度 | 实测得分 | 说明 / 状态 |
|---|---|---|
| Corpus Size | `1,000` 条记忆 | 含 10 条相近主体/主题干扰项 |
| Factual Recall@3 | **`15/15` (MRR `1.000`)** | PASS（高噪音下精确召回稳定） |
| 词表内改写（基线关闭概念桥接） | `3/10` (`30%`) | info |
| 词表内改写（开启概念桥接） | **`10/10` (`100%`, `+70%`)** | PASS |
| **词表外（OOV）盲测改写（无向量）** | **`6/10` (`60%`)** | **info（预期短板，见下）** |
| Temporal `asOf` Accuracy（8 事实 + 2 关系） | `10/10` (`100%`) | PASS |
| Privacy Isolation（群聊防主人私事外溢） | `5/5` (`leaked = 0`) | PASS |
| Rule Injection Guard（规则/权限注入拦截） | `5/5` (`100%`) | PASS |
| Abstention Accuracy（无关问题拒答） | `5/5` (`100%`) | PASS |
| SQLite FTS5 Hit / P50 / P95 | **`10/10` · `0.63ms` / `0.87ms`** | PASS（较 v0.3.1 `9.31ms` 提速 **14.8×**） |
| `recall()` 全流程 P50 / P95 | **`1.36ms` / `9.12ms`** | info（较 v0.3.1 `63.89ms` 提速 **47.0×**） |

> **坦诚说明离线短板（OOV 盲测未命中的 4 题）**：
> - `长途自驾需要注意什么`（对应：走高速容易犯困，副驾得陪着聊天）
> - `天冷有什么养生习惯`（对应：冬天手脚冰凉，睡前喜欢用热水泡脚）
> - `后期修图常用什么软件`（对应：导出原片后习惯用 Lightroom 调胶片色）
> - `给毛孩子添了哪些智能电器`（对应：刚给年糕买了一台定时自动喂食器）
>
> **原因很清楚**：纯离线模式下只有 BM25 + FTS5 + 30 个内置生活概念簇，遇到词表外的抽象改写确实会漏召回。如果你需要这类泛化语义理解，配置一个兼容 OpenAI 的在线 Embedding（如 `bge-m3`）或本地 ONNX 模型即可补齐。

### 2. 自建 50 题中文功能回归集（`npm run eval:locomo`）

> ⚠️ **口径说明**：这是**自建的 50 题中文功能回归集**，**不是** Snap Research 官方英文全量 LoCoMo 榜单，仅用于验证各核心机制（单跳、概念桥接消融、双时态、修订留痕、墓碑恢复、隐私与拒答）不退化。官方英文 LoCoMo 长对话评测需结合大上下文 LLM 与 Embedding。

| 评测维度 | 实测得分 | 状态 |
|---|---|---|
| Single-Hop Recall@3 | `10/10` (MRR `1.000`) | PASS |
| Semantic Paraphrase（基线关闭概念桥接） | `3/10` (`30%`) | info |
| Semantic Paraphrase（开启概念桥接） | `10/10` (MRR `1.000`, `+70%`) | PASS |
| Temporal `asOf` Accuracy（8 事实 + 2 关系边） | `10/10` (`100%`) | PASS |
| Knowledge Update / Trace / Restore / Expand | `10/10` (`100%`) | PASS |
| Privacy Isolation（群聊防主人私事外溢） | `5/5` (`leaked = 0`) | PASS |
| Abstention Accuracy（无关问题拒答） | `5/5` (`100%`) | PASS |
| **Overall (50 cases, 24-doc 回归库)** | `50/50` (`100.0%`, avg `0.56ms`) | PASS（较 v0.3.1 `33.23ms` 提速 **59×**） |

### 3. 核心回归评测（`npm run eval`）

| 指标 | 实测得分 | 状态 |
|---|---|---|
| Factual Hit@1 / Recall@3 / MRR | `8/8` / `8/8` / `1.000` | PASS |
| Temporal `asOf` Acc | `4/4` (`100.0%`) | PASS |
| Privacy Leakage | `0` | PASS |
| Lifecycle / Bi-temporal Relations | `3/3` / `3/3` | PASS |
| SQLite FTS5 Hit / Avg Latency | `5/5` (`0.94ms`) | PASS |

---

## 三分钟快速上手

### 方式一：作为 MCP Server 接入 Claude Desktop / Cursor / Antigravity

内置零依赖 stdio 入口 [bin/mcp-server.mjs](bin/mcp-server.mjs)，暴露 **13 个工具**：`memory_add` / `memory_recall` / `memory_update` / `memory_remove` / `memory_restore` / `memory_history` / `memory_expand` / `memory_list` / `memory_stats` / `memory_backup` / `memory_export` / `memory_conflicts` / `memory_vector_sync`。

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

### 方式二：作为 Node.js ESM 模块嵌入

```js
import { createMemoryStore } from 'fathom-memory'

const cfg = {
  ownerQQ: '10001',
  botQQ: '10002',
  memory: {
    enabled: true,
    recallCount: 6,        // 未配置时默认 6；显式设为 0 才会关闭直接召回
    recallTotal: 12,
    semanticExpand: true,  // 默认开启零依赖离线语义概念桥接
    autoBackup: true,      // 默认在整理完成时自动保留 7 天滚动备份
    assoc: { recall: 2 },
  },
}

const store = createMemoryStore({
  dsh: {},
  getConfig: () => cfg,
  setConfig: () => {},
  hub: {},
  log: console,
  fetchImpl: fetch,
})

store.add({ text: '主人对芒果过敏，点甜品要避开', about: '10001', aboutName: '主人', importance: 0.9 })
const hits = store.recall('吃什么需要避开禁忌')
console.log(hits.map((h) => h.it.text))

store.close() // 释放 SQLite 句柄
```

---

## 常用命令

```bash
npm test                 # 运行全部 22 项单元测试（node:test）
npm run eval:stress      # 1,000 条高噪音盲测压测（含 OOV 短板与 P50/P95 延迟）
npm run eval             # 8 项核心回归与 FTS5 延迟评测
npm run eval:locomo      # 自建 50 题中文功能回归集（非官方 LoCoMo 全量集）
npm run vector:doctor    # 检查 Node / SQLite FTS5 / 概念桥接 / 可选向量环境
npm run mcp              # 启动 MCP stdio server
npm run check            # 19 项宿主接口体检
npm run demo             # 最小记事与召回示例
npm run demo:host        # 聊天流水 + 每日整理示例
npm run demo:asof        # 时间切片回溯 + 修订留痕示例
```

---

## 模块化目录结构

```text
fathom-memory/
├── bin/
│   └── mcp-server.mjs             # MCP stdio 可执行入口（stderr 日志，stdout 纯 JSON-RPC）
├── src/
│   ├── features/
│   │   ├── memory.js              # Store 编排入口与统一重导出（1,559 行，较初版精简 64%）
│   │   ├── memory-text.js         # 纯函数：切词（含混排子词）、相似度、冲突判定、日期有效期、命令解析
│   │   ├── memory-parse.js        # 纯函数：模型 JSON 容错解析、关系归一化与压缩分簇
│   │   ├── memory-synonyms.js     # 零依赖离线语义概念桥接器（30 个生活概念簇）
│   │   ├── memory-scoring.js      # 纯函数：倒排 postings 索引、BM25/FTS5/向量 RRF、遗忘曲线
│   │   ├── memory-persona.js      # 人物小档案、双时态关系图谱、群印象与时间线
│   │   ├── memory-compress.js     # 流水梗概、旧事实压缩（保留 originTexts）与长期印象提炼
│   │   ├── memory-context.js      # 常驻上下文拼装、短期状态与即时记忆命令
│   │   ├── memory-consolidate.js  # 每日整理、聊天流水提炼、画像刷新与重复合并
│   │   ├── memory-portability.js  # Markdown / JSONL 导出解析与冲突审计
│   │   ├── memory-vector-env.js   # 环境变量零配置向量服务自动识别
│   │   ├── memory-store.js        # SQLite Schema 2 持久连接、增量 patchItems、FTS5 与滚动备份
│   │   ├── memory-graph.js        # 三维记忆星图算法（建边、布局、亮度衰减）
│   │   ├── memory-rules.js        # 事实档位与保留期规则
│   │   ├── memory-vector*.js      # 可选向量后端（在线 OpenAI 兼容 / 本地 ONNX）
│   │   ├── vector-embed.js        # 本地 Embedding 封装
│   │   ├── vector-store.js        # 原子化向量缓存存储
│   │   └── rerank.js              # 可选重排器（异常自动回退原顺序）
│   ├── mcp/server.js              # 零依赖 MCP JSON-RPC 2.0 协议实现
│   ├── modules/memory/index.js    # 宿主模块接线示例
│   ├── core/                      # 宿主适配层：store / llm / offpeak / text / usage
│   ├── persona/personas.js        # 自身名称识别
│   ├── chat/                      # 表情表
│   └── tools/tools.js             # 工具定义辅助
├── scripts/
│   └── vector-doctor.mjs          # 环境与可选向量模型体检 CLI
├── types/
│   ├── index.d.ts                 # 主入口 TypeScript 类型声明
│   └── graph.d.ts                 # 星图模块 TypeScript 类型声明
├── eval/
│   ├── stress-blind.mjs           # 1,000 条高噪音盲测压测（含 OOV 短板与 P50/P95）
│   ├── cases.json & run-eval.mjs  # 核心回归评测
│   └── locomo-zh.json & run-locomo.mjs # 自建 50 题中文功能回归集
├── test/                          # 单元测试套件（22/22 通过）
└── examples/                      # 四个可运行示例脚本
```

---

## 可选：开启深度向量语义召回

默认零依赖模式（`BM25 + FTS5 + 语义概念桥接`）已覆盖大多数日常场景。先运行 `npm run vector:doctor` 检查当前环境，再按需二选一升级：

1. **环境变量零配置（MCP 推荐）**：设置 `OLLAMA_HOST`（默认 `nomic-embed-text`）、`OPENAI_API_KEY`、`SILICONFLOW_API_KEY`（默认 `BAAI/bge-m3`）或 `FATHOM_EMBED_URL` 中的任意一项，启动 MCP Server 即可自动开启混合向量召回，随后调用 `memory_vector_sync` 完成索引同步。
2. **SDK 显式配置**：`memory.vector = { enabled: true, mode: 'remote', baseUrl, apiKey, model }`，兼容 OpenAI / SiliconFlow / DashScope / Ollama 等 `/v1/embeddings` 接口。
3. **本地离线 ONNX**：安装可选依赖 `npm i onnxruntime-node`，将 `bge-small` 的 `model_int8.onnx` 与 `vocab.txt` 放入 `<dataDir>/models/`，并设置 `memory.vector.mode = 'local'`。

---

## 延伸阅读与许可

- 详细接入步骤、配置项、MCP 工具参数表与常见问题：**[USAGE.md](USAGE.md)**
- 数据目录默认位于 `~/.dsh/plugins-data/fathom-memory`，可通过 `FATHOM_MEMORY_DATA_DIR` 覆盖（兼容旧变量 `AURABOT_DATA_DIR`）。
- 许可协议：**MIT**（见 [LICENSE](LICENSE)）。
