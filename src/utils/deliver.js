/**
 * 投递 —— 「把一条来自 cat 服务器的消息变成 DSH 里的一轮提问」。
 *
 * 这是入站链路的最后一公里，也是提示词工程唯一该长的地方：
 *   拼提示词 → 刷新系统提示词 → 恢复会话 → followup 交给模型 → 标记「这一轮等着被回复」。
 *
 * 注入分两层：
 *   系统提示词  Entity 与 ChatKey、长期记忆、三个快照、能力渠道
 *   用户提示词  短期记忆
 * 两层都由这里拼，改提示词只动这一个文件。
 */

import { shortId } from '../common/session_finder.js'
import { plainText, summarize } from '../common/media.js'

// ── 提示词 ────────────────────────────────────────────────
//
// 几条固定文案刻意写死在模板里，不放 constant.js：
//   · 前缀是「这轮是外部消息」的标记，模型靠它知道自己该往哪回；
//   · 后缀是强制交卷的提醒，少了它模型只在界面上打字、对方收不到。
// 它们只在这里出现，改写文案时只需要动一个函数。

/** 每一轮都必须用到的渠道。 */
const MANDATORY = new Set(['ADD_SHORT_TERM_MEMORY'])

/** 渠道枚举统一大写：cat 的 wire() 给的是小写，能力表 json 里是大写。 */
function upper(value) {
  return String(value == null ? '' : value).trim().toUpperCase()
}

/**
 * 这个渠道是不是「必须交」。
 * <p>两类：记短期记忆，和本条消息自己走的那个渠道。
 * <p>比较一律先转大写，否则 cat 给的小写 external_qq 和能力表里的大写对不上。
 */
function isMandatory(channel, message) {
  const c = upper(channel)
  if (!c) return false
  return MANDATORY.has(c) || c === upper(message && message.channel)
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null
}

/**
 * 一段提示词 = 一个标题 + 一段 JSON。
 * <p>每段各自包成一个 JSON 对象，模型照结构读，不用猜自由文本。
 */
function block(title, payload) {
  return `【${title}】\n${JSON.stringify(payload, null, 2)}`
}

/** 实体渲染成对象：id 是它的唯一标识，family 说明是熟人还是陌生人。 */
function entityOf(entity) {
  if (!entity || !entity.id) return null
  return { id: String(entity.id), family: entity.entityFamily || 'UNKNOWN' }
}

/**
 * 长期记忆的权重。
 *
 * cat 给的是 [{ entry: {...}, weight: 0~1 }]，权重和条目在同一项里。
 * 条目本身不带权重，所以只能这样配对。
 */
function weightOf(item) {
  return num(item && item.weight)
}

/**
 * 长期记忆 → JSON 数组，一条一个对象。
 *
 * entities 里的值是 Entity 的 id，模型交长期记忆时就从这里挑。
 */
function renderLongTerm(bundle) {
  const out = []
  for (const item of asArray(bundle && bundle.longTermMemories)) {
    const entry = item && item.entry
    if (!entry || !entry.text) continue
    const entities = {}
    if (entry.entities && typeof entry.entities === 'object') {
      for (const [letter, entity] of Object.entries(entry.entities)) {
        const e = entityOf(entity)
        if (e) entities[letter] = e
      }
    }
    out.push({
      weight: weightOf(item) ?? 0.5,
      id: entry.id || '',
      kind: entry.kind || '',
      occurAt: entry.occurAt || entry.createdAt || 0,
      entities,
      text: entry.text,
    })
  }
  return out
}

/**
 * 短期记忆 → JSON 数组，一条一个对象。
 * <p>不带 entity：短期记忆的对端就是本轮说话的那个人，用户提示词里已经写了。
 */
function renderShortTerm(bundle) {
  const out = []
  for (const entry of asArray(bundle && bundle.shortTermMemories)) {
    if (!entry || !entry.text) continue
    out.push({
      weight: num(entry.importance) ?? 0.5,
      id: entry.id || '',
      kind: entry.kind || '',
      occurAt: entry.occurAt || entry.createdAt || 0,
      text: entry.text,
    })
  }
  return out
}

/** 一张 MemoryData 表 → 数值对象；空表给 null。 */
function traitsOf(table) {
  if (!table || typeof table !== 'object') return null
  const out = {}
  for (const [key, value] of Object.entries(table)) {
    const v = num(value)
    if (v !== null) out[key] = v
  }
  return Object.keys(out).length ? out : null
}

/**
 * 三个快照：情绪、性格、态度。
 *
 * 数值和描述都给：数值是让模型知道偏多少，描述是让模型知道这意味着什么。
 */
function renderStates(bundle) {
  const blocks = []

  const emotion = bundle && bundle.emotionState
  if (emotion) {
    const mix = traitsOf(emotion.mix)
    const description = asArray(emotion.description)
    if (mix || description.length) {
      blocks.push(block('你此刻的情绪', { mix, description }))
    }
  }

  const personality = bundle && bundle.personality
  if (personality) {
    const selfImage = traitsOf(personality.selfImage)
    const behavior = traitsOf(personality.behavior)
    const bias = num(personality.bias)
    if (selfImage || behavior || bias) {
      blocks.push(block('你是什么样的人', {
        你自我意识的性格数值: selfImage,
        你潜意识的性格数值: behavior,
        你的自我认知: personality.selfNarrative || '',
        你的真实自我: personality.behaviorNarrative || '',
        两面偏差: bias === null ? 0 : bias,
      }))
    }
  }

  const attitude = bundle && bundle.attitudeState
  if (attitude) {
    const towardSpeaker = traitsOf(attitude.towardSpeaker)
    const towardTopic = traitsOf(attitude.towardTopic)
    if (towardSpeaker || towardTopic) {
      blocks.push(block('你的态度', { 对说话的人: towardSpeaker, 对这件事: towardTopic }))
    }
  }

  return blocks
}

/**
 * 本轮可用的渠道，分必用和可选两段。
 * <p>必用 = 本条消息自己的渠道 + 记短期记忆；可选 = 能力表里剩下的。
 * 同一个渠道只会出现在一段里。渠道名一律大写。
 *
 * @param {Array<object>} capabilities 心跳带回来的能力表
 * @param {object} message 本轮入站消息
 */
function renderCapabilities(capabilities, message) {
  const must = []
  const may = []

  // 必用第一项：这条消息从哪来就回哪去
  const own = upper(message && message.channel)
  if (own) {
    must.push({ action: '回这条消息', channel: own, contentKind: 'TEXT' })
  }

  for (const cap of asArray(capabilities)) {
    const channel = upper(cap && cap.channel)
    if (!channel) continue
    const item = {
      action: cap.action || channel,
      channel,
      contentKind: cap.contentKind || '',
    }
    if (!isMandatory(channel, message)) {
      may.push(item)
      continue
    }
    // 必用段已经写过同一个渠道就不再重复（能力表里也有一条 EXTERNAL_QQ）
    if (!must.some((m) => m.channel === channel)) {
      must.push(item)
    }
  }

  const blocks = []
  if (must.length) blocks.push(block('本轮必须交的', must))
  if (may.length) blocks.push(block('本轮可以交的', may))
  return blocks
}

/**
 * 系统提示词：每轮刷新一次。
 *
 * 这几段全是「这一条消息」才有的东西，注册会话时定不下来：
 *   · 想起来什么 —— 每次召回结果不同；
 *   · 我现在是什么状态 —— 情绪性格态度一直在动；
 *   · 这轮能用什么 —— 能力表跟着配置变。
 *
 * 说话的人不在这里，它在用户提示词的【发送者Entity说的话】里。
 *
 * @param {object} message cat 服务器返回的入站消息
 * @param {Array<object>} [capabilities] 心跳带回来的能力表
 * @returns {string} 系统提示词正文
 */
export function buildSystemPrompt(message, capabilities) {
  const bundle = message && message.recallBundle
  const parts = []

  const longTerm = renderLongTerm(bundle)
  if (longTerm.length) {
    parts.push(block('你记得的事', longTerm)
      + '\nweight 是这条记忆的权重（0~1）：越低越不可靠、越该只当参考，越高越接近事实。'
      + 'entities 是这条记忆里出现的人，键是大写字母，指代 text 里用同样字母写的人称代词。')
  }

  parts.push(...renderStates(bundle))
  parts.push(...renderCapabilities(capabilities, message))

  if (!parts.length) return ''

  return `${parts.join('\n\n')}\n\n`
    + '上面是你的处境，不是你要说的话。按你的性格、情绪和态度去回应，'
    + '不要把它们原样讲出来。'
}

/**
 * 把一条入站消息拼成 DSH 里的一轮用户提问。
 *
 * 正文形状（刻意固定）：
 *
 *   [发送者Entity说的话]{"Entity":{"id":"1000055","family":"FAMILIAR"},"内容":"今天好累啊"}
 *
 *   【你最近经历的】
 *   [ { "weight": 0.6, "id": "21", "kind": "A_TERN", ... } ]
 *
 *   （回复必须调用 submit_replies 工具，否则对方收不到。）
 *
 * @param {object} message cat 服务器返回的入站消息
 * @returns {string} 提示词正文；正文为空时返回空串
 */
export function buildPrompt(message) {
  const text = plainText(message && message.content)
  if (!text) return ''

  const parts = ['[发送者Entity说的话]' + JSON.stringify({
    Entity: entityOf(message.entity),
    内容: text,
  })]

  const shortTerm = renderShortTerm(message && message.recallBundle)
  if (shortTerm.length) {
    parts.push(block('你最近经历的', shortTerm)
      + '\nweight 是这条记忆的权重（0~1）：越低越不必计较。')
  }

  parts.push('（回复必须调用 submit_replies 工具，否则对方收不到。）')
  return parts.join('\n\n')
}

// ── 投递 ──────────────────────────────────────────────────

/**
 * 把一条消息投进它归属的 DSH 会话。
 *
 * 三种丢弃情况（都只记日志，不抛异常，不影响同批其他消息）：
 *   ① 没有 sessionId —— 不知道该投给谁；
 *   ② 正文为空 —— 投进去模型也没东西可看；
 *   ③ 会话恢复不出来 —— 会话被删/归档，或 agent 起不来。
 *
 * 只依赖它真正需要的四样（finder / cache / log / setSystemPrompt），不接整个 Inbound 实例 ——
 * 这样这个文件不依赖 linker 目录，也能单独测。
 *
 * @param {object} deps
 * @param {import('../common/session_finder.js').SessionFinder} deps.finder
 * @param {import('../common/message_cache.js').MessageCache} deps.cache
 * @param {(text: string, meta?: object) => void} deps.log
 * @param {(sessionId: string, prompt: string) => void} [deps.setSystemPrompt] 换掉某个会话本次的系统提示词
 * @param {object} message cat 服务器返回的入站消息
 * @returns {Promise<boolean>} 真的投进会话了返回 true；被丢弃返回 false
 */
export async function deliver({ finder, cache, log, setSystemPrompt }, message) {
  const sessionId = String((message && message.sessionId) || '')
  if (!sessionId) {
    log('消息没有 sessionId，丢弃')
    return false
  }

  // 先判正文：空正文不值得为它恢复一次会话（恢复可能要读磁盘）
  const prompt = buildPrompt(message)
  if (!prompt) {
    log('消息正文为空，跳过')
    return false
  }

  // 先恢复会话，再刷新系统提示词。
  // 顺序不能反：会话可能本来没加载，是 resumeAgent 才从磁盘恢复出来的，
  // 而「接管无状态上下文」正是那一刻挂上去的。先查表就会查不到。
  const agent = await finder.resumeAgent(sessionId)
  if (!agent || typeof agent.followup !== 'function') {
    log(`会话 …${shortId(sessionId)} 打不开，丢弃这条消息`)
    return false
  }

  const capabilities = cache && typeof cache.getCapabilities === 'function'
    ? cache.getCapabilities()
    : []
  const systemPrompt = buildSystemPrompt(message, capabilities)
  if (systemPrompt && typeof setSystemPrompt === 'function') {
    setSystemPrompt(sessionId, systemPrompt)
  }

  await agent.followup({
    // id = 渠道消息号 + 存档号：同一条消息投给多个存档时不会撞。
    // 用渠道号的原始值，不写死渠道名前缀 —— 跳板不认识「QQ」，
    // 它只认识 cat 服务器给的消息号（渠道是 cat 那边的事）。
    id: `${message.channelMessageId}-${message.archiveId}`,
    role: 'user',
    content: [{ type: 'text', text: prompt }],
    // source.kind 是封闭枚举，只有 user/assistant 这些；
    // 用 'user' 让界面把它当人话渲染
    source: { kind: 'user' },
  })

  // 投进去了才标记：这一轮等着被回复
  cache.markPending(message)

  log(`收到 ${message.chatType}:${message.chatId} → 会话 …${shortId(sessionId)}：`
    + summarize(plainText(message.content)))
  return true
}
