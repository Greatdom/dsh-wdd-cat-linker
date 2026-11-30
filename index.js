/**
 * DSH ↔ 服务器跳板 —— 插件入口。
 *
 * 业务：
 *   ① 心跳：告诉 cat 服务器「这些会话我能服务」，连同会话名；
 *   ② 入站：取 cat 服务器队列 → 落池 → ack → followup 进 DSH 会话；
 *   ③ 出站：模型调 submit_replies 交卷 → turn/end 时推回 cat 服务器 → 按 ack 清缓存。
 */

import Schema from '@deepseek-ai/schemastery'

import { Heartbeat } from './src/linker/heartbeat.js'
import { Inbound } from './src/linker/inbound.js'
import { Outbound } from './src/linker/outbound.js'
import { Bridge } from './src/linker/bridge.js'
import { createSubmitRepliesTool } from './src/utils/submit_tool.js'
import { takeOverSession } from './src/utils/stateless_context.js'
import { blockScheduleTools } from './src/utils/schedule_guard.js'
import { MessageCache } from './src/common/message_cache.js'
import { SessionFinder } from './src/common/session_finder.js'
import { LocalStore, DEFAULTS, configFilePath, registerRoutes } from './src/common/setting_store.js'
import { LinkerLogger } from './src/common/logger.js'
import { OUTBOUND_SWEEP_INTERVAL_MS } from './src/common/constant.js'

/** 插件名（cordis 用它做去重/卸载标识）。 */
export const name = 'dsh-wdd-cat-linker'

export const inject = ['agents', 'sessions', 'sessionTitle', 'timer', 'tools', 'workspaceRegistry']

/**
 * 插件配置。
 *
 * 每项的默认值都取自 setting_store 的 DEFAULTS（也就是 SPEC），不在这里另写一份 ——
 * 设置页渲染、保存夹取、运行时读取、启动默认，四个地方用同一份定义。
 *
 * 注意：这里的 default 只在**插件启动时**生效。用户之后在设置页改的值
 * 会写进 LocalStore，运行时必须用 store.get(key) 读，才能拿到最新值。
 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(DEFAULTS.enabled).description('总开关。关着 = 完全不收发'),
  catBaseUrl: Schema.string().default(DEFAULTS.catBaseUrl).description('cat 服务器地址'),
  heartbeatIntervalMs: Schema.number().default(DEFAULTS.heartbeatIntervalMs)
    .description('心跳间隔（毫秒）'),
  inboundIntervalMs: Schema.number().default(DEFAULTS.inboundIntervalMs)
    .description('轮询待投递队列的间隔（毫秒）'),
  requestTimeoutMs: Schema.number().default(DEFAULTS.requestTimeoutMs)
    .description('单次请求超时（毫秒）'),
  logUploadLimit: Schema.number().default(DEFAULTS.logUploadLimit)
    .description('每次心跳上报几条日志给中转站（10~200）'),
  outboundFailTtlMs: Schema.number().default(DEFAULTS.outboundFailTtlMs)
    .description('推送失败的出站消息保留多久再丢弃（毫秒，5000~600000）'),
  systemPrompt: Schema.string().default('')
    .description('无状态模式下的固定人设；留空则只抹历史、不改系统提示词'),
})

export function apply(ctx, config) {
  const settings = { ...Config(), ...(config || {}) }

  // 日志：既打到宿主控制台，也留一份给心跳上报 ——
  const logger = new LinkerLogger({
    sink: (text, entry) => {
      try {
        const line = `[cat-linker] ${text}`
        if (entry.level === 'ERROR') ctx.logger?.error?.(line)
        else if (entry.level === 'WARN') ctx.logger?.warn?.(line)
        else ctx.logger?.info?.(line)
      } catch {
        // 宿主日志不可用时不影响链路
      }
    },
  })
  const log = (text, meta) => logger.log(text, meta)

  const bridge = new Bridge({
    baseUrl: settings.catBaseUrl,
    timeoutMs: settings.requestTimeoutMs,
  })
  const finder = new SessionFinder(ctx, log)
  const cache = new MessageCache()

  // ── 本地配置 ──────────────────────────────────────────────
  const store = new LocalStore({
    file: configFilePath(ctx),
    settings,
    log,
  })
  store.hydrate()

  // 设置页读写路由。
  try {
    ctx.inject(['webServer'], (webCtx) => {
      try {
        const dispose = registerRoutes(webCtx, store)
        if (typeof dispose !== 'function') {
          log('设置页路由没挂上（webServer.register 不可用）')
        }
      } catch (error) {
        log('设置页路由注册失败：' + String((error && error.message) || error))
      }
    })
  } catch (error) {
    log('拿不到 webServer 服务（设置页不可用）：' + String((error && error.message) || error))
  }

  // ── 三个业务件 ────────────────────────────────────────────
  /**
   * sessionId → 那个会话的 setSystemPrompt。每轮刷新系统提示词走这张表。
   * <p>键存两种写法（带/不带 session- 前缀）：cat 给的 sessionId 和 DSH 内部的
   * agent.session.id 不一定同一种形态，只存一种会查不到。
   */
  const systemPromptSetters = new Map()

  /** 已接管过无状态上下文的会话 id（去重计数用）。 */
  const attachedSessions = new Set()

  /** 一个会话 id 的所有可能写法。 */
  const sessionIdForms = (raw) => {
    const s = String(raw == null ? '' : raw).trim()
    if (!s) return []
    return s.startsWith('session-') ? [s, s.slice('session-'.length)] : [s, 'session-' + s]
  }

  const setSystemPrompt = (sessionId, prompt) => {
    for (const id of sessionIdForms(sessionId)) {
      const setter = systemPromptSetters.get(id)
      if (typeof setter === 'function') {
        setter(prompt)
        log(`系统提示词已注入：会话 …${String(sessionId).slice(-8)}，${String(prompt).length} 字`)
        return
      }
    }
    // 查不到就要看得见：不然「提示词没注入」永远查不出原因
    log(`系统提示词没注入：会话 …${String(sessionId).slice(-8)} 没被接管过`
      + `（已接管 ${attachedSessions.size} 个会话：${[...attachedSessions].map((s) => s.slice(-8)).join(',')}）`)
  }

  const heartbeat = new Heartbeat({ bridge, finder, logger, store, cache, log })
  const inbound = new Inbound({ bridge, finder, cache, setSystemPrompt, log })
  const outbound = new Outbound({ bridge, cache, log })

  // ── 交卷工具 ──────────────────────────────────────────────
  //
  // 工具的 schema 由能力表生成，所以必须等第一次心跳把能力表带回来再注册 ——
  // 早注册会固化成兜底 schema，模型就交不了记忆条目了。
  //
  // 两件事必须在这里防住：
  //   ① 服务只在激活时取得到 —— 插件卸载后 ctx 失效，再去读 ctx.tools 会抛
  //      "cannot get required service in inactive context"。所以只在激活期间取一次存着。
  //   ② 注册由异步心跳回调触发，可能晚于卸载 —— 用 disposed 短路。
  const tools = (() => {
    try {
      return ctx.tools || null
    } catch {
      return null
    }
  })()
  let disposed = false
  let toolRegistered = false
  const registerSubmitTool = () => {
    if (disposed || toolRegistered) return
    if (!tools || typeof tools.register !== 'function') return
    if (!cache.getCapabilities().length) return
    toolRegistered = true
    tools.register(createSubmitRepliesTool({
      onSubmit: (draft) => outbound.submit(draft),
      getCapabilities: () => cache.getCapabilities(),
      log,
    }))
    log(`交卷工具已注册（${cache.getCapabilities().length} 条能力）`)
  }

  if (!tools || typeof tools.register !== 'function') {
    log('宿主没提供 tools 服务 —— 模型无法交卷，出站不可用')
  }

  // ── 日程工具拦截 ──────────────────────────────────────────
  blockScheduleTools(ctx, cache, log)

  // ── 无状态上下文 ──────────────
  //
  // 接管时挂上的是「可刷新」的系统提示词：settings.systemPrompt 只是初值，
  // 之后每收到一条消息，deliver.js 就通过 setSystemPrompt(sessionId, text) 换一次。
  const attach = (agent) => {
    if (disposed) return ''
    const returned = takeOverSession(agent.ctx, {
      systemPrompt: settings.systemPrompt,
      cache,
      log,
    })
    const sessionId = String((agent.session?.id) || agent.sessionId || '')
    if (sessionId && returned && typeof returned.setSystemPrompt === 'function') {
      // 两种写法都登记，cat 给过来的 id 是哪种形态都能命中
      for (const id of sessionIdForms(sessionId)) {
        systemPromptSetters.set(id, returned.setSystemPrompt)
      }
      attachedSessions.add(sessionId)
    }
    return sessionId
  }

  ctx.on('agent/created', ({ agent }) => {
    if (disposed || !settings.enabled) return
    if (!agent) {
      log('agent/created 没带 agent')
      return
    }
    if (!agent.ctx) {
      log('agent.ctx 不存在，无法接管')
      return
    }
    try {
      const sessionId = attach(agent)
      log(`接管会话 …${sessionId.slice(-8)} 的无状态上下文`)
    } catch (error) {
      log('接管无状态上下文失败：' + String((error && error.message) || error))
    }
  })

  // 已在运行的 agent 不会再触发 agent/created —— 补接管一次以触发无状态上下文
  try {
    const agents = ctx.get?.('agents') ?? ctx.agents
    if (agents && typeof agents.list === 'function') {
      let resumed = 0
      for (const agent of agents.list() || []) {
        if (!agent || !agent.ctx) continue
        try {
          attach(agent)
          resumed++
        } catch (error) {
          log('补接管失败：' + String((error && error.message) || error))
        }
      }
      if (resumed > 0) log(`补接管 ${resumed} 个已在运行的会话`)
    }
  } catch (error) {
    log('枚举已有 agent 失败：' + String((error && error.message) || error))
  }

  // ── 出站 ────────────────────────────────────
  ctx.effect(() => {
    const dispose = ctx.on('session/event', (session, event) => {
      if (disposed || !settings.enabled) return
      try {
        outbound.handleSessionEvent(session, event)
      } catch (error) {
        // 单个事件出错绝不能把宿主的事件总线搞崩
        log('处理会话事件出错：' + String((error && error.message) || error))
      }
    })
    return () => {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        // ignore
      }
    }
  }, 'dsh-wdd-cat-linker: 出站监听会话事件')

  // ── 心跳 ────────────────────────────────────────────────
  if (typeof ctx.interval !== 'function') {
    log('宿主没提供 timer（ctx.interval 不存在）—— 服务器 → DSH 收不到消息')
    return
  }
  ctx.interval(() => {
    if (disposed || !settings.enabled) return
    void heartbeat.tick().then(() => {
      if (disposed) return
      inbound.setSessionIds([...heartbeat.sessions.keys()])
      registerSubmitTool()
    })
  }, settings.heartbeatIntervalMs)
  // ── 入站 ────────────────────────────────────────────────
  ctx.interval(() => {
    if (disposed || !settings.enabled) return
    void inbound.tick()
  }, settings.inboundIntervalMs)

  // ── 失败出站清理 ──────────────────────────────────────────
  // 推失败的回复留在出站池里，过了 outboundFailTtlMs 就丢掉。
  // 每次现读设置：store.get() 已按 SPEC 校正，改 ttl 立即生效，扫描频率与它无关。
  ctx.interval(() => {
    if (disposed || !settings.enabled) return
    try {
      outbound.sweepFailed(store.get('outboundFailTtlMs'))
    } catch (error) {
      log('清理失败出站消息出错：' + String((error && error.message) || error))
    }
  }, OUTBOUND_SWEEP_INTERVAL_MS)

  // ── 卸载清理 ──────────────────────────────────────────────
  ctx.effect(() => () => {
    disposed = true
    heartbeat.dispose()
    inbound.dispose()
    outbound.dispose()
    systemPromptSetters.clear()
  }, 'dsh-wdd-cat-linker: 卸载清理')

  // ── 启动：立刻报一次心跳 ──────────────────────────────────
  // 心跳是异步的，卸载可能发生在它回来之前 —— 每个 await 之后都要复查。
  void (async () => {
    if (!settings.enabled) {
      log('总开关是关的，不发心跳也不取消息')
      return
    }
    await heartbeat.tick()
    if (disposed) return
    inbound.setSessionIds([...heartbeat.sessions.keys()])
    registerSubmitTool()
  })()
}
