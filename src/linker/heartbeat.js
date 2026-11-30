/** 专门管理心跳 */

import { API } from '../common/api.js'

/**
 * 心跳：
 */
export class Heartbeat {
  /**
   * @param {object} deps
   * @param {import('../linker/bridge.js').Bridge} deps.bridge
   * @param {import('../common/session_finder.js').SessionFinder} deps.finder
   * @param {import('../common/logger.js').LinkerLogger} [deps.logger] 日志缓冲
   * @param {{ get: (key: string) => any }} [deps.store] 本地配置；每轮现读，设置页改完下一跳生效
   * @param {import('../common/message_cache.js').MessageCache} [deps.cache] 用来存回包里的能力表
   * @param {(text: string, meta?: object) => void} deps.log
   */
  constructor({ bridge, finder, logger, store, cache, log }) {
    this.bridge = bridge
    this.finder = finder
    this.logger = logger || null
    this.store = store || null
    this.cache = cache || null
    this.log = log
    /** 正在跑的一轮（single-flight）。 */
    this.running = null
    this.stopped = false
    /** 最近一次算出的会话表，inbound 用它的键去取消息。 */
    this.sessions = new Map()
    /** 上次报上去的清单，没变就不重复刷日志。 */
    this.lastReported = null
    this.failed = false
  }

  /** 心跳入口。上一轮没跑完就复用上一轮心跳 */
  tick() {
    if (this.stopped) return Promise.resolve()
    if (this.running) return this.running
    this.running = this.#run()
      .catch((error) => {
        this.log('心跳出错：' + String((error && error.message) || error))
      })
      .finally(() => {
        this.running = null
      })
    return this.running
  }

  async #run() {
    this.sessions = await this.finder.getAllSessions()

    // 先取日志快照再发心跳。
    // 条数每轮现读设置：store.get() 已按 SPEC 校正，这里不再重复夹取。
    const logs = this.logger ? this.logger.recent(this.store.get('logUploadLimit')) : []

    const body = {
      sessions: Object.fromEntries(this.sessions),
    }
    if (logs.length) {
      body.logs = logs
    }

    let reply
    try {
      reply = await this.bridge.post(API.heartbeat, body)
    } catch (error) {
      if (!this.failed) {
        this.log('心跳上报失败（中转站没起来？）：' + String((error && error.message) || error))
        this.failed = true
      }
      return
    }
    this.failed = false

    // 回包里带的能力表整体替换：交卷工具的 schema 和提示词的能力段都读它
    const capabilities = reply && reply.data && reply.data.capabilities
    if (Array.isArray(capabilities) && this.cache) {
      this.cache.setCapabilities(capabilities)
    }

    const key = [...this.sessions.keys()].join(',')
    if (key !== this.lastReported) {
      this.lastReported = key
      this.log(`心跳：报上 ${this.sessions.size} 个可用会话`
        + (Array.isArray(capabilities) ? `，带回 ${capabilities.length} 条能力` : ''))
    }
  }

  dispose() {
    this.stopped = true
  }
}
