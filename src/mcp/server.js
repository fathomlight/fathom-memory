// Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 stdio server for fathom-memory.

export const MCP_TOOLS = [
  {
    name: 'memory_add',
    description: 'Add a new long-term memory entry (fact, preference, event, or agreement).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Memory text to store.' },
        about: { type: 'string', description: 'Subject ID (e.g., user ID).' },
        aboutName: { type: 'string', description: 'Subject display name.' },
        chatId: { type: 'string', description: 'Source conversation ID (e.g., private:owner).' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
        importance: { type: 'number', minimum: 0, maximum: 1, description: 'Importance score (0-1).' },
        tier: { description: 'Retention tier (0=permanent, 1=short, 2=long, 3=important, 4=brief, 5=minor).' },
        validFrom: { type: 'string', description: 'Optional valid-from date (YYYY-MM-DD).' },
        validUntil: { type: 'string', description: 'Optional valid-until date (YYYY-MM-DD).' },
        kind: { type: 'string', description: 'Memory kind (fact, seen, gist).' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_recall',
    description: 'Recall relevant memories using hybrid BM25, FTS5, temporal asOf filtering, and privacy scoping.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query.' },
        limit: { type: 'number', description: 'Maximum number of direct hits to return.' },
        asOf: { type: 'string', description: 'Optional ISO date (YYYY-MM-DD) for point-in-time recall.' },
        about: { type: 'string', description: 'Optional subject ID to boost.' },
        where: { type: 'string', description: 'Conversation context for privacy scoping (e.g., group:123).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_update',
    description: 'Update an existing memory while keeping prior wording in history().revisions.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory ID.' },
        text: { type: 'string', description: 'Updated text.' },
        importance: { type: 'number', minimum: 0, maximum: 1 },
        tags: { type: 'array', items: { type: 'string' } },
        validFrom: { type: 'string' },
        validUntil: { type: 'string' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_remove',
    description: 'Remove a memory entry by ID.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Memory ID.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_restore',
    description: 'Restore a tombstoned/superseded memory by ID.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Memory ID.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_history',
    description: 'Inspect revision history, validity window, and supersession metadata for a memory ID.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Memory ID.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_expand',
    description: 'Expand a compressed abstract or gist ID back to its original source texts.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Abstract or gist ID.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_list',
    description: 'List memories optionally filtered by a keyword string.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Optional keyword filter.' },
        limit: { type: 'number', description: 'Max entries to return (default 50).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_stats',
    description: 'Return memory statistics, backend/FTS5 status, and rolling backup count.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'memory_backup',
    description: 'Create a rolling JSON snapshot backup under <dataDir>/backups/.',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean', description: 'Overwrite today backup if it already exists.' },
        maxDays: { type: 'number', description: 'Number of rolling daily backups to keep (default 7).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_export',
    description: 'Export memories in Obsidian/Git-friendly Markdown or lossless JSONL format.',
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['markdown', 'jsonl'], description: 'Export format (default markdown).' },
        includeOutdated: { type: 'boolean', description: 'Include archived/superseded entries.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_conflicts',
    description: 'Audit unresolved memory conflicts (conflictWith) and superseded entries (supersededBy).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'memory_vector_sync',
    description: 'Synchronize stored memories into the configured vector embedding index (Ollama/OpenAI/SiliconFlow/ONNX).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
]

function jsonResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function jsonError(id, code, message, data) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } }
}

function toolPayload(data, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  }
}

export function createMcpHandler(store, { serverName = 'fathom-memory', serverVersion = '0.4.0' } = {}) {
  async function callTool(name, args = {}) {
    switch (name) {
      case 'memory_add':
        return store.add(args)
      case 'memory_recall': {
        const query = String(args.query || '')
        let vecHits
        try {
          if (store.stats?.().vectorReady && typeof store.vectorHits === 'function') {
            vecHits = await store.vectorHits(query)
          }
        } catch {
          vecHits = undefined
        }
        const hits = store.recall(query, {
          limit: args.limit,
          asOf: args.asOf,
          about: args.about,
          where: args.where,
          ...(Array.isArray(vecHits) && vecHits.length ? { vectorHits: vecHits } : {}),
        })
        return hits.map((h) => ({
          id: h.it?.id,
          text: h.it?.text,
          about: h.it?.about,
          aboutName: h.it?.aboutName,
          chatId: h.it?.chatId,
          tags: h.it?.tags,
          importance: h.it?.importance,
          score: Number((h.score || 0).toFixed(4)),
          rankScore: h.rankScore !== undefined ? Number(h.rankScore.toFixed(4)) : undefined,
          validFrom: h.it?.validFrom ?? null,
          validUntil: h.it?.validUntil ?? null,
        }))
      }
      case 'memory_update': {
        const { id, ...patch } = args
        return store.update(id, patch)
      }
      case 'memory_remove':
        return store.remove(args.id)
      case 'memory_restore':
        return store.restore(args.id)
      case 'memory_history':
        return store.history(args.id)
      case 'memory_expand':
        return store.expand(args.id)
      case 'memory_list': {
        const cap = Math.max(1, Math.min(500, Number(args.limit) || 50))
        const list = store.list(String(args.filter || ''))
        return { total: list.length, items: list.slice(0, cap) }
      }
      case 'memory_stats': {
        const backups = typeof store.backups === 'function' ? store.backups() : []
        const storage = typeof store.storageStatus === 'function' ? store.storageStatus() : null
        return { ...store.stats(), storage, backupCount: backups.length }
      }
      case 'memory_backup':
        return typeof store.backup === 'function'
          ? store.backup({ force: Boolean(args.force), maxDays: args.maxDays ?? 7 })
          : { ok: false, message: 'backup is not supported by this store' }
      case 'memory_export': {
        const fmt = args.format === 'jsonl' ? 'jsonl' : 'markdown'
        const includeOutdated = Boolean(args.includeOutdated)
        if (fmt === 'jsonl') {
          if (typeof store.exportJsonl !== 'function') return { ok: false, message: 'exportJsonl is not supported by this store' }
          return { format: 'jsonl', content: store.exportJsonl({ includeOutdated }) }
        }
        if (typeof store.exportMarkdown !== 'function') return { ok: false, message: 'exportMarkdown is not supported by this store' }
        return { format: 'markdown', content: store.exportMarkdown({ includeOutdated }) }
      }
      case 'memory_conflicts':
        return typeof store.conflicts === 'function'
          ? store.conflicts()
          : { unresolved: [], superseded: [], total: 0 }
      case 'memory_vector_sync':
        return typeof store.vectorSync === 'function'
          ? await store.vectorSync()
          : { ok: false, message: 'vectorSync is not supported by this store' }
      default:
        return null
    }
  }

  return {
    async handleMessage(msg) {
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
        return jsonError(msg?.id ?? null, -32600, 'Invalid Request')
      }
      const { id, method, params } = msg
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return null
      }
      if (method === 'initialize') {
        return jsonResult(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: serverName, version: serverVersion },
        })
      }
      if (method === 'ping') {
        return jsonResult(id, {})
      }
      if (method === 'tools/list') {
        return jsonResult(id, { tools: MCP_TOOLS })
      }
      if (method === 'tools/call') {
        const toolName = params?.name
        if (!toolName || !MCP_TOOLS.some((t) => t.name === toolName)) {
          return jsonResult(id, toolPayload({ ok: false, error: `Unknown tool: ${toolName}` }, true))
        }
        try {
          const out = await callTool(toolName, params?.arguments || {})
          return jsonResult(id, toolPayload(out))
        } catch (error) {
          return jsonResult(id, toolPayload({ ok: false, error: error?.message || String(error) }, true))
        }
      }
      return jsonError(id ?? null, -32601, `Method not found: ${method}`)
    },
  }
}

export function startStdioServer(store, opts = {}) {
  const handler = createMcpHandler(store, opts)
  let buffer = ''
  let closed = false

  const shutdown = () => {
    if (closed) return
    closed = true
    try { store.close?.() } catch {}
  }

  const writeResponse = (resp) => {
    if (resp !== null && resp !== undefined) {
      process.stdout.write(JSON.stringify(resp) + '\n')
    }
  }

  const onLine = async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      writeResponse(jsonError(null, -32700, 'Parse error'))
      return
    }
    const resp = await handler.handleMessage(msg)
    writeResponse(resp)
  }

  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    let idx
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      void onLine(line)
    }
  })
  process.stdin.on('end', () => {
    if (buffer.trim()) void onLine(buffer).finally(shutdown)
    else shutdown()
  })
  process.on('SIGINT', () => { shutdown(); process.exit(0) })
  process.on('SIGTERM', () => { shutdown(); process.exit(0) })

  return { handler, close: shutdown }
}
