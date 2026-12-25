export type MemoryTier = 0 | 1 | 2 | 3 | 4 | 5 | 'core'

export interface MemoryAssocConfig {
  enabled?: boolean
  limit?: number
  hops?: number
  recall?: number
}

export interface MemoryVectorConfig {
  enabled?: boolean
  mode?: 'local' | 'remote' | string
  baseUrl?: string
  model?: string
  apiKey?: string
}

export interface MemoryRerankConfig {
  enabled?: boolean
  provider?: 'local' | 'remote' | string
  baseUrl?: string
  model?: string
  apiKey?: string
}

export interface MemoryConfig {
  enabled?: boolean
  /** Direct recall limit per turn. Defaults to 6 when omitted; set 0 to disable direct recall. */
  recallCount?: number
  /** Combined direct + associative recall cap (0 = unlimited). */
  recallTotal?: number
  recallMode?: 'always' | 'trigger'
  recallTriggers?: string[]
  preferPersonal?: boolean
  dailyConsolidate?: boolean
  extractDailyBatches?: number
  tierDays?: Record<string, number>
  capacity?: Record<string, number>
  residentMaxChars?: number
  followUp?: boolean
  autoBackup?: boolean
  semanticExpand?: boolean
  assoc?: MemoryAssocConfig
  vector?: MemoryVectorConfig
  rerank?: MemoryRerankConfig
  [key: string]: unknown
}

export interface MemoryHostConfig {
  ownerQQ?: string
  ownerName?: string
  botQQ?: string
  model?: { provider?: string; model?: string }
  memory?: MemoryConfig
  [key: string]: unknown
}

export interface MemoryRevision {
  text: string
  at: number
  [key: string]: unknown
}

export interface MemoryItem {
  id: string
  text: string
  about?: string
  aboutName?: string
  chatId?: string
  kind?: string
  source?: string
  tags?: string[]
  importance?: number
  tier?: MemoryTier
  at?: number
  saidAt?: number
  validFrom?: number | string
  validUntil?: number | string
  invalidAt?: number | null
  supersededBy?: string | null
  compressedInto?: string | null
  abstractOf?: string[]
  hitDays?: number
  lastHit?: number
  history?: MemoryRevision[]
  [key: string]: unknown
}

export interface MemoryAddInput {
  text: string
  about?: string
  aboutName?: string
  chatId?: string
  tags?: string[]
  importance?: number
  source?: string
  kind?: string
  tier?: MemoryTier
  validFrom?: number | string
  validUntil?: number | string
  speaker?: string
  status?: 'fact' | 'hearsay' | 'guess' | string
  confidence?: number
  [key: string]: unknown
}

export interface MemoryActionResult {
  ok: boolean
  id?: string
  message?: string
  [key: string]: unknown
}

export interface MemoryRecallOptions {
  about?: string | string[]
  limit?: number
  where?: string
  context?: string
  onlyAbout?: string | string[]
  preferPersonal?: boolean
  requireAbout?: boolean
  shown?: boolean
  groupChatId?: string
  includeGroup?: boolean
  excludeAbout?: string | string[]
  vectorHits?: Array<{ id: string; score: number }>
  ftsHits?: Array<{ id: string; rank: number }>
  period?: string | Record<string, unknown>
  /** Retrieve memories as they were valid at this timestamp or ISO date string. */
  asOf?: number | string
  /** Enable/disable offline semantic concept expansion (default true). */
  semanticExpand?: boolean
  ownerScope?: boolean
  scopeChatId?: string
}

export interface MemoryRecallHit {
  it: MemoryItem
  score: number
  assocHop?: number
  assocOf?: string
  [key: string]: unknown
}

export interface MemoryHistory {
  id: string
  text: string
  at?: number
  about: string
  aboutName: string
  chatId: string
  kind: string
  tier?: MemoryTier
  importance?: number
  supersededBy: string | null
  invalidAt: number | null
  validFrom: number | null
  validUntil: number | null
  revisions: MemoryRevision[]
}

export interface MemoryExpandEntry {
  id?: string
  text: string
  at?: number
  about?: string
  validFrom?: number | null
  validUntil?: number | null
  abstractOf?: string[]
  [key: string]: unknown
}

export interface MemoryChatRef {
  kind: 'private' | 'group' | string
  userId?: string
  groupId?: string
  chatId?: string
  nickname?: string
}

export interface MemoryLogger {
  info?: (...args: unknown[]) => void
  warn?: (...args: unknown[]) => void
  debug?: (...args: unknown[]) => void
  error?: (...args: unknown[]) => void
}

export interface MemoryStoreOptions {
  dsh?: Record<string, unknown>
  getConfig: () => MemoryHostConfig
  setConfig?: ((updater: (cfg: MemoryHostConfig) => MemoryHostConfig) => void) | null
  hub?: Record<string, unknown>
  log?: MemoryLogger
  fetchImpl?: typeof fetch
}

export interface MemoryMetaEntry {
  id: string
  tier?: MemoryTier
  tau: number
  lastHit: number
  at: number
  importance: number
}

export interface MemoryStats {
  factTiers: unknown
  count: number
  auto: number
  events: number
  outdated: number
  vector: number
  vectorReady: boolean
  vectorMode: string
  vectorModel: { present: boolean; running: boolean; error: string } | null
  vectorLocal: { wanted: boolean; ready: boolean; enabled: boolean }
  assoc: number
  assocAt: number
  tierSince: number
}

export interface MemoryBackupResult {
  ok: boolean
  skipped: boolean
  file: string
  kept: number
  pruned: number
}

export interface MemoryFtsHit {
  id: string
  rank: number
}

export interface MemoryRelationInput {
  id?: string
  subj: string
  subjQq?: string
  pred: string
  obj: string
  objQq?: string
  chatId?: string
  speaker?: string
  at?: number
  validFrom?: number | string
  validUntil?: number | string
  [key: string]: unknown
}

export interface MemoryPersonaGraphOptions {
  asOf?: number | string
  includeHistory?: boolean
}

export interface MemoryConflictReport {
  unresolved: Array<{
    id: string
    text: string
    conflictWith: string
    about: string
    aboutName: string
    chatId: string
    at: number | null
    question: string | null
  }>
  superseded: Array<{
    id: string
    text: string
    supersededBy: string
    replacementText: string | null
    replacementAt: number | null
    invalidAt: number | null
    validUntil: number | null
    about: string
    aboutName: string
    chatId: string
  }>
  total: number
}

export interface MemoryImportResult {
  ok: boolean
  imported: number
  skipped: number
  errors: Array<{ line: number; error: string }>
}

export interface MemoryStorageStatus {
  backend: 'sqlite' | 'json' | string | undefined
  schema: number | null
  fts: boolean
  reason: string
}

export interface MemoryStore {
  add(input: MemoryAddInput): MemoryActionResult
  addEvent(input: MemoryAddInput): MemoryActionResult
  recentEvents(limit?: number): MemoryItem[]
  update(id: string, patch: Partial<MemoryAddInput>): MemoryActionResult
  remove(id: string): MemoryActionResult
  restore(id: string): MemoryActionResult
  recall(query: string, options?: MemoryRecallOptions): MemoryRecallHit[]
  recallAsync(query: string, options?: MemoryRecallOptions): Promise<MemoryRecallHit[]>
  recallHint(
    chat: MemoryChatRef,
    queryText: string,
    prevText?: string,
    sessionId?: string,
    speakers?: string[],
    vectorHits?: Array<{ id: string; score: number }>,
    record?: boolean
  ): string
  recallHintAsync(
    chat: MemoryChatRef,
    queryText: string,
    prevText?: string,
    sessionId?: string,
    speakers?: string[]
  ): Promise<string>
  contextFor(chat: MemoryChatRef, sessionId?: string): string
  recentContextFor(chat: MemoryChatRef): string
  speakerContextFor(chat: MemoryChatRef, sessionId?: string): string
  consolidate(options?: { includeToday?: boolean }): Promise<Record<string, unknown>>
  tick(): Promise<unknown>
  topicScore(text: string): number
  compressDetails(...args: unknown[]): Promise<unknown>
  compressOld(...args: unknown[]): Promise<unknown>
  history(id: string): MemoryHistory | null
  expand(id: string): MemoryExpandEntry[] | null
  list(filter?: string | Record<string, unknown>): MemoryItem[]
  page(filter?: string | Record<string, unknown>, options?: { limit?: number; offset?: number }): unknown
  metaAll(): MemoryMetaEntry[]
  archived(): MemoryItem[]
  setTier(id: string, tier: 0 | 1 | 2 | 3): MemoryActionResult
  setAutoRecall(on: boolean): MemoryActionResult
  touch(...args: unknown[]): unknown
  stats(): MemoryStats
  profiles(): Array<{ qq: string; [key: string]: unknown }>
  setProfile(qq: string, profile: Record<string, unknown>): unknown
  buildProfile(...args: unknown[]): Promise<unknown>
  personaOverview(): unknown
  personaGraph(options?: MemoryPersonaGraphOptions): { nodes: Array<Record<string, unknown>>; links: Array<Record<string, unknown>> }
  saveRelation(relation: MemoryRelationInput): MemoryActionResult
  deleteRelation(id: string): MemoryActionResult
  ftsSearch(query: string, options?: { limit?: number }): MemoryFtsHit[]
  backup(options?: { maxDays?: number; force?: boolean }): MemoryBackupResult
  backups(): string[]
  exportMarkdown(options?: { includeOutdated?: boolean; title?: string; now?: number }): string
  exportJsonl(options?: { includeOutdated?: boolean; now?: number }): string
  importJsonl(text: string, options?: { dedupe?: boolean }): MemoryImportResult
  conflicts(options?: { now?: number }): MemoryConflictReport
  storageStatus(): MemoryStorageStatus
  flush(): void
  insights(): Array<{ key: string; name: string; list: unknown[] }>
  setInsights(key: string, list: Array<string | Record<string, unknown>>): unknown
  gists(): Array<Record<string, unknown>>
  timeline(): Array<Record<string, unknown>>
  deleteGist(id: string): unknown
  vectorStatus(): Record<string, unknown>
  vectorTest(text: string): Promise<unknown>
  vectorSync(): unknown
  vectorReset(): Record<string, unknown>
  rerankStatus(): Record<string, unknown>
  rerankTest(text: string): Promise<unknown>
  buildAssoc(...args: unknown[]): unknown
  lastConsolidate(): Record<string, unknown> | null
  close(): void
  [key: string]: unknown
}

export const RELATED_MIN_SCORE: number
export const RELATED_LIMIT: number
export const ASSOC_MIN_SIM: number
export const ASSOC_LIMIT: number
export const ASSOC_RECALL_LIMIT: number
export const ASSOC_HOPS: number
export const ASSOC_HOPS_MAX: number
export const ASSOC_HOP_DECAY: number
export const ASSOC_BUMP: number
export const ASSOC_BUMP_EVERY: number
export const TIER_GROW: Record<string, unknown>
export const SEEN_META_LIMITS: Record<string, number>
export const RETENTION_BASE: number
export const COMPRESS: {
  maxCallsPerRun: number
  minItems: number
  maxItems: number
  minChars: number
  maxChars: number
  keepImportance: number
}

export function createMemoryStore(options: MemoryStoreOptions): MemoryStore
export function validFromOf(item: MemoryItem): number | undefined
export function validUntilOf(item: MemoryItem): number | undefined
export function isCurrent(item: MemoryItem, now?: number): boolean
export function tokenize(text: string): string[]
export function similarity(a: string, b: string): number
export function conflicting(a: string, b: string): boolean
export function sameFact(a: string, b: string): boolean
export function buildIndex(items: MemoryItem[]): unknown
export function search(idx: unknown, query: string, options?: Record<string, unknown>): MemoryRecallHit[]
export function memoryLine(item: MemoryItem, now?: number): string
export function retention(item: MemoryItem, now?: number, base?: number): number
export function shouldForget(item: MemoryItem, now?: number, eventExpireDays?: number, retentionBase?: number): boolean
export function pastWindow(query: string, now?: number, triggers?: string[]): unknown
export function parseFacts(out: string): Array<Record<string, unknown>>
export function parseExtraction(out: string): Record<string, unknown>
export function looksLikeRuleMemory(text: string): boolean
export function isRelationActiveAt(relation: Record<string, unknown>, at?: number): boolean
export const CONCEPT_GROUPS: string[][]
export function expandQueryTerms(query: string, options?: { maxExpanded?: number; weight?: number }): Array<{ term: string; weight: number }>
