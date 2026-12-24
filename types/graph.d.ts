export type StarTier = 'short' | 'long' | 'core'
export type HostTier = 0 | 1 | 2 | 3 | 'core'

export interface GraphMemoryItem {
  id: string
  text: string
  about?: string
  aboutName?: string
  tags?: string[]
  tier?: StarTier | HostTier
  importance?: number
  at?: number
  lastHit?: number
  hitDays?: number
  [key: string]: unknown
}

export interface GraphEdge {
  from?: string
  to?: string
  source?: string
  target?: string
  weight?: number
  [key: string]: unknown
}

export interface GraphLayout3d {
  positions: Record<string, [number, number, number] | { x: number; y: number; z: number }>
  edges?: GraphEdge[]
  [key: string]: unknown
}

export const LAYOUT_VERSION: number
export const FADING_ID: string
export const FADING_LABEL: string
export const FADING_THRESHOLD: number
export const ARCHIVED_ID: string
export const ARCHIVED_LABEL: string
export const EVENT_ROOT_ID: string
export const TIER_TO_STAR: Record<string | number, StarTier>
export const STAR_TO_TIER: Record<StarTier, 1 | 2 | 3>
export const STAR_TIER_LABEL: Record<StarTier, string>

export function initialStability(item: GraphMemoryItem): number
export function brightness(star: Record<string, unknown>, item: GraphMemoryItem, now?: number): number
export function regionOf(item: GraphMemoryItem): string
export function grams(text: string): Set<string> | string[]
export function similarity(a: string, b: string): number
export function buildEdges(items: GraphMemoryItem[], perStar?: number): GraphEdge[]
export function layoutGraph3d(items: GraphMemoryItem[], options?: Record<string, unknown>): GraphLayout3d
export function brightnessLabel(value: number): string
export function toStarTier(tier?: HostTier): StarTier
export function toHostTier(starTier: StarTier): 1 | 2 | 3
