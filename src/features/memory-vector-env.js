// Zero-config embedding provider auto-detection from environment variables.
// Supports custom OpenAI-compatible endpoints, local Ollama, OpenAI, and SiliconFlow.

function stripTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '')
}

function normalizeBaseUrl(url) {
  return stripTrailingSlash(url).replace(/\/embeddings\/?$/i, '')
}

function normalizeOllamaBaseUrl(host) {
  const clean = stripTrailingSlash(host || 'http://127.0.0.1:11434')
  const withScheme = /^https?:\/\//i.test(clean) ? clean : `http://${clean}`
  if (/\/v1$/i.test(withScheme)) return withScheme
  return `${withScheme}/v1`
}

/**
 * Resolve remote vector embedding configuration from environment variables.
 * Priority: FATHOM_EMBED_URL > OLLAMA_HOST / OLLAMA_EMBED_MODEL > OPENAI_API_KEY > SILICONFLOW_API_KEY.
 * Returns null when no provider env var is configured.
 */
export function resolveVectorEnv(env = process.env) {
  if (!env || typeof env !== 'object') return null

  const customUrl = String(env.FATHOM_EMBED_URL || '').trim()
  if (customUrl) {
    const dims = Number(env.FATHOM_EMBED_DIMS)
    return {
      enabled: true,
      mode: 'remote',
      provider: 'custom',
      baseUrl: normalizeBaseUrl(customUrl),
      model: String(env.FATHOM_EMBED_MODEL || '').trim() || 'text-embedding-3-small',
      apiKey: String(env.FATHOM_EMBED_API_KEY || ''),
      ...(Number.isFinite(dims) && dims > 0 ? { dimensions: Math.round(dims) } : {}),
    }
  }

  const ollamaHost = String(env.OLLAMA_HOST || '').trim()
  const ollamaModel = String(env.OLLAMA_EMBED_MODEL || '').trim()
  if (ollamaHost || ollamaModel) {
    return {
      enabled: true,
      mode: 'remote',
      provider: 'ollama',
      baseUrl: normalizeOllamaBaseUrl(ollamaHost),
      model: ollamaModel || 'nomic-embed-text',
      apiKey: String(env.OLLAMA_API_KEY || 'ollama'),
    }
  }

  const openaiKey = String(env.OPENAI_API_KEY || '').trim()
  if (openaiKey) {
    return {
      enabled: true,
      mode: 'remote',
      provider: 'openai',
      baseUrl: normalizeBaseUrl(env.OPENAI_BASE_URL || 'https://api.openai.com/v1'),
      model: String(env.OPENAI_EMBED_MODEL || '').trim() || 'text-embedding-3-small',
      apiKey: openaiKey,
    }
  }

  const sfKey = String(env.SILICONFLOW_API_KEY || '').trim()
  if (sfKey) {
    return {
      enabled: true,
      mode: 'remote',
      provider: 'siliconflow',
      baseUrl: 'https://api.siliconflow.cn/v1',
      model: String(env.SILICONFLOW_EMBED_MODEL || '').trim() || 'BAAI/bge-m3',
      apiKey: sfKey,
    }
  }

  return null
}
