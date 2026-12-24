#!/usr/bin/env node
// fathom-memory standalone MCP stdio server.
// IMPORTANT: Never write logs to stdout; stdout is reserved strictly for JSON-RPC frames.

import { createMemoryStore } from '../src/features/memory.js'
import { startStdioServer } from '../src/mcp/server.js'

const ownerId = process.env.FATHOM_MEMORY_OWNER_ID || 'owner'
const botId = process.env.FATHOM_MEMORY_BOT_ID || 'assistant'

const cfg = {
  ownerQQ: ownerId,
  botQQ: botId,
  memory: {
    enabled: true,
    recallCount: 6,
    recallTotal: 12,
    autoBackup: true,
  },
}

const stderrLog = {
  info: (...args) => process.stderr.write(`[fathom-memory] ${args.join(' ')}\n`),
  warn: (...args) => process.stderr.write(`[fathom-memory WARN] ${args.join(' ')}\n`),
  debug: () => {},
}

const store = createMemoryStore({
  dsh: {},
  getConfig: () => cfg,
  setConfig: () => {},
  hub: {},
  log: stderrLog,
  fetchImpl: fetch,
})

startStdioServer(store, { serverName: 'fathom-memory', serverVersion: '0.2.0' })
