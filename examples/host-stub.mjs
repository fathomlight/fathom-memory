// 示例共用的宿主替身：假流水、假模型、样例配置。
// 三个示例都从这儿取，接自己的宿主时照着改这一个文件就行。

export const OWNER = '10001'
export const BOT = '10002'

/** 把 [{ day, chatId, who, uid, text, t }] 按天分组，喂给 hub.chatLogOf() */
export function groupLogs(rows) {
  const map = new Map()
  for (const r of rows) {
    if (!map.has(r.day)) map.set(r.day, [])
    map.get(r.day).push({
      chatId: r.chatId,
      kind: r.kind || 'chat',
      who: r.who,
      uid: r.uid,
      text: r.text,
      t: r.t,
    })
  }
  return map
}

/** 聊天流水替身：只实现记忆核心会调的那两个方法 */
export function stubHub(logs) {
  return {
    chatLogDays: () => [...logs.keys()].sort(),
    chatLogOf: (day) => logs.get(day) || [],
    refreshFriends: async () => {},
  }
}

/**
 * 模型替身。
 * answer(system, userText) 返回一段文本；默认什么都不提炼。
 * 流式切片是为了走和真模型一样的 llm.stream 路径。
 */
export function stubLlm(answer = () => '{"facts":[]}') {
  return {
    async *stream(params) {
      const text = String(params.system || '')
      const user = (params.messages?.[0]?.content || [])
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('')
      const out = String(answer(text, user) ?? '')
      for (let i = 0; i < out.length; i += 12) yield { type: 'text-delta', text: out.slice(i, i + 12) }
      yield { type: 'usage', usage: { inputTokens: 800, outputTokens: 120 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

/** 一份能跑通全部接口的配置；覆盖项直接传进来即可 */
export function stubConfig(over = {}) {
  return {
    ownerQQ: OWNER,
    botQQ: BOT,
    ownerName: '主人',
    debug: false,
    allow: { private: [] },
    model: { provider: 'stub', model: 'stub' },
    memory: {
      enabled: true,
      capacity: {},
      tierDays: {},
      platforms: {},
      groupMemory: true,
      followUp: false,
      profileOnlyAcquainted: false,
      dailyConsolidate: true,
      recallMode: 'always',
      recallCount: 6,
      recallTotal: 12,
      assoc: { recall: 2 },
      ...(over.memory || {}),
    },
    ...over,
  }
}

export const quietLog = {
  info: () => {},
  warn: (...a) => console.warn('[warn]', ...a),
  debug: () => {},
}

export const verboseLog = {
  info: (...a) => console.log('[info]', ...a),
  warn: (...a) => console.warn('[warn]', ...a),
  debug: () => {},
}
