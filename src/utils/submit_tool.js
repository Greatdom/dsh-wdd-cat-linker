import { defineTool } from '@deepseek-ai/dsh-tools'

export const SUBMIT_REPLIES = 'submit_replies'

/**
 * 把一个能力的 args 字段清单渲染成一行提示。
 *
 * args 是自由对象（不能给每个渠道各写一套 schema，那个用不了），
 * 所以模型怎么填全看这里拼出来的字段说明。
 *
 * @param {object} capability 能力表里的一条
 * @returns {string} 形如 "text(string，必填：说出来的话)；importance(number：有多重要)"
 */
function describeArgs(capability) {
  const schema = capability.itemSchema
  const props = schema && schema.properties
  if (!props) return ''

  const required = Array.isArray(schema.required) ? schema.required : []
  const parts = []
  for (const [key, value] of Object.entries(props)) {
    const type = value && value.type ? String(value.type) : ''
    const note = []
    if (type) note.push(type)
    if (value && Array.isArray(value.enum)) note.push(`取值 ${value.enum.join(' / ')}`)
    if (required.includes(key)) note.push('必填')
    const head = note.length ? `${key}（${note.join('，')}）` : key
    const desc = value && typeof value.description === 'string'
      ? `：${value.description}`
      : ''
    parts.push(`${head}${desc}`)
  }
  return parts.join('；')
}

/**
 * 生成交卷项的参数 schema。
 *
 * 不用 oneOf：DSH 要求 oneOf 恰好命中一个分支，而分支里又不能标必填，
 * 模型少写 channel 就会同时命中多个分支，整个调用被判成非法参数。
 * 所以给扁平结构 —— channel 是枚举且必填，args 是自由对象，字段说明写进 description，
 * 具体形状由 cat 按 channel 解包。
 *
 * @param {Array<object>} usable 可用的能力
 */
function buildItemsSchema(usable) {
  // 渠道名一律大写：提示词里写的是大写，这里要是给小写，模型照着提示词填就会被判非法
  const channelOf = (c) => String(c && c.channel == null ? '' : c.channel).trim().toUpperCase()

  const channels = usable.length
    ? usable.map(channelOf)
    : ['EXTERNAL_QQ']

  const hints = usable.length
    ? usable.map((c) => `· ${channelOf(c)} — args: ${describeArgs(c) || '见能力说明'}`)
    : ['· EXTERNAL_QQ — args: text（你要说的话）']

  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      channel: {
        type: 'string',
        enum: channels,
        required: true,
        description: `这一项交给哪个渠道。各渠道的 args 字段如下：\n${hints.join('\n')}`,
      },
      args: {
        type: 'object',
        additionalProperties: true,
        required: true,
        description: '这一项的内容，必须是对象。字段按 channel 取 channel 说明里的清单，'
          + '例如 args 写成 {"text": "在呢"} 这种形状，别写成字符串。',
      },
    },
  }
}

/**
 * submit_replies 工具:令模型强制按指定格式回复
 *
 * 交卷项的形状由能力表决定，所以能力表必须先到手。
 *
 * @param {object} deps
 * @param {(draft: object) => void} deps.onSubmit 交卷回调
 * @param {() => Array<object>} deps.getCapabilities 现读能力表
 * @param {(text: string) => void} deps.log
 */
export function createSubmitRepliesTool({ onSubmit, getCapabilities, log }) {
  const capabilities = typeof getCapabilities === 'function' ? getCapabilities() : []
  const usable = (Array.isArray(capabilities) ? capabilities : [])
    .filter((c) => c && c.channel && c.itemSchema)

  if (!usable.length && typeof log === 'function') {
    log('能力表为空，交卷工具只支持发文本')
  }

  const itemSchema = buildItemsSchema(usable)

  return defineTool({
    name: SUBMIT_REPLIES,
    description:
      '把回复发到外部聊天、把记忆记进存档的唯一通道。'
      + '只有本轮由外部聊天消息触发时（提示里会写明来自谁、发在哪）才用它，'
      + '此时回复必须全部走这里，不能只用普通文本，否则对方收不到。'
      + '如果本轮是用户在界面上直接对话、没有外部来源，就不要调用，正常用文本回答。',
    parameters: {
      items: {
        type: 'array',
        description: '按顺序交上来的每一项。不想说话就给空数组。',
        items: itemSchema,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'integer', required: true },
          sessionId: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已交卷 ${value.accepted} 项。`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const sessionId = String(
        (exec && exec.session && (exec.session.id || exec.session.sessionId))
        || (exec && exec.sessionId)
        || (exec && exec.agent && exec.agent.session && exec.agent.session.id)
        || ''
      ).trim()

      const items = Array.isArray(args && args.items) ? args.items : []
      const accepted = items.filter((item) => item && item.channel && item.args)

      onSubmit({
        sessionId,
        turn: Number(exec && exec.turn) || -1,
        items: accepted.map((item) => ({
          channel: String(item.channel).trim(),
          args: item.args,
        })),
      })

      return { accepted: accepted.length, sessionId }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: '交卷',
      kind: 'other',
      rawInput: args,
    }),
  })
}
