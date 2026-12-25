// Portable export/import (Markdown / JSONL) and conflict audit helpers for fathom-memory.
import { isCurrent, saidTime, validFromOf, validUntilOf } from './memory-text.js'

function isoDate(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return ''
  try { return new Date(n).toISOString().slice(0, 10) } catch { return '' }
}

function escapeMd(text) {
  return String(text || '').replace(/\r?\n/g, ' ').trim()
}

function formatItemBullet(item, now) {
  const parts = []
  const d = isoDate(saidTime(item))
  if (d) parts.push(`[${d}]`)
  parts.push(escapeMd(item.text))
  const meta = []
  const from = isoDate(validFromOf(item))
  const until = isoDate(validUntilOf(item))
  if (until) meta.push(`${from || '?'}→${until}`)
  if (item.importance !== undefined) meta.push(`imp:${Number(item.importance).toFixed(2)}`)
  if (item.tier !== undefined) meta.push(`tier:${item.tier}`)
  if (item.supersededBy) meta.push(`supersededBy:${item.supersededBy}`)
  if (item.conflictWith) meta.push(`conflict:"${escapeMd(item.conflictWith)}"`)
  const tags = Array.isArray(item.tags) ? item.tags.filter(Boolean).map((t) => `#${String(t).replace(/\s+/g, '_')}`) : []
  if (tags.length) meta.push(tags.join(' '))
  if (!isCurrent(item, now) && item.invalidAt) meta.push(`archived:${isoDate(item.invalidAt)}`)
  return `- ${parts.join(' ')}${meta.length ? ` (${meta.join(' · ')})` : ''}`
}

/**
 * Export memories to Obsidian/Git-friendly Markdown with YAML frontmatter.
 */
export function exportMarkdown(state, { includeOutdated = false, title = 'fathom-memory Export', now = Date.now() } = {}) {
  const items = Array.isArray(state?.items) ? state.items : []
  const active = items.filter((m) => isCurrent(m, now))
  const outdated = items.filter((m) => !isCurrent(m, now))

  const groups = new Map()
  for (const m of active) {
    const label = String(m.aboutName || m.about || 'General').trim() || 'General'
    let list = groups.get(label)
    if (!list) { list = []; groups.set(label, list) }
    list.push(m)
  }

  const lines = [
    '---',
    `title: ${JSON.stringify(title)}`,
    `exportedAt: ${new Date(now).toISOString()}`,
    `activeCount: ${active.length}`,
    `outdatedCount: ${outdated.length}`,
    '---',
    '',
    `# ${title}`,
    '',
  ]

  const labels = [...groups.keys()].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  if (!labels.length) {
    lines.push('_No active memories._', '')
  } else {
    for (const label of labels) {
      lines.push(`## ${label}`, '')
      const list = groups.get(label).slice().sort((a, b) => (saidTime(b) || 0) - (saidTime(a) || 0))
      for (const m of list) lines.push(formatItemBullet(m, now))
      lines.push('')
    }
  }

  if (includeOutdated && outdated.length) {
    lines.push('## Archived / Superseded', '')
    const sorted = outdated.slice().sort((a, b) => (b.invalidAt || b.at || 0) - (a.invalidAt || a.at || 0))
    for (const m of sorted) lines.push(formatItemBullet(m, now))
    lines.push('')
  }

  return lines.join('\n')
}

/**
 * Export memories, relations, and profiles as lossless JSONL.
 */
export function exportJsonl(state, { includeOutdated = true, now = Date.now() } = {}) {
  const lines = []
  const items = Array.isArray(state?.items) ? state.items : []
  for (const item of items) {
    if (!includeOutdated && !isCurrent(item, now)) continue
    lines.push(JSON.stringify({ recordType: 'item', ...item }))
  }
  const relations = Array.isArray(state?.relations) ? state.relations : []
  for (const rel of relations) {
    lines.push(JSON.stringify({ recordType: 'relation', ...rel }))
  }
  const profiles = state?.profiles && typeof state.profiles === 'object' ? state.profiles : {}
  for (const [qq, profile] of Object.entries(profiles)) {
    lines.push(JSON.stringify({ recordType: 'profile', qq, ...profile }))
  }
  return lines.join('\n') + (lines.length ? '\n' : '')
}

/**
 * Safely parse JSONL text into { records, errors }.
 */
export function parseJsonl(text) {
  const records = []
  const errors = []
  const rawLines = String(text || '').split(/\r?\n/)
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim()
    if (!line) continue
    try {
      const obj = JSON.parse(line)
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        errors.push({ line: i + 1, error: 'Record must be a JSON object' })
        continue
      }
      records.push(obj)
    } catch (error) {
      errors.push({ line: i + 1, error: error?.message || String(error) })
    }
  }
  return { records, errors }
}

/**
 * Audit unresolved conflicts (conflictWith) and superseded items (supersededBy).
 */
export function collectConflicts(state, { now = Date.now() } = {}) {
  const items = Array.isArray(state?.items) ? state.items : []
  const byId = new Map(items.map((m) => [String(m.id), m]))
  const unresolved = []
  const superseded = []

  for (const m of items) {
    if (isCurrent(m, now) && m.conflictWith) {
      unresolved.push({
        id: m.id,
        text: m.text,
        conflictWith: m.conflictWith,
        about: m.about || '',
        aboutName: m.aboutName || '',
        chatId: m.chatId || '',
        at: m.at || null,
        question: m.followUp?.question || null,
      })
    }
    if (m.supersededBy) {
      const replacement = byId.get(String(m.supersededBy)) || null
      superseded.push({
        id: m.id,
        text: m.text,
        supersededBy: m.supersededBy,
        replacementText: replacement?.text ?? null,
        replacementAt: replacement?.at ?? null,
        invalidAt: m.invalidAt || null,
        validUntil: validUntilOf(m) || null,
        about: m.about || '',
        aboutName: m.aboutName || '',
        chatId: m.chatId || '',
      })
    }
  }

  return { unresolved, superseded, total: unresolved.length + superseded.length }
}
