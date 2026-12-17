/**
 * 中文思考守护（Host 侧）：
 *
 * 1. 会话开始（每个模型请求的系统提示）就带上固定指令，让模型始终用简体中文思考；
 * 2. 监听已提交的 assistant 消息，判断其中的 reasoning 是否跑偏成其他语言，
 *    跑偏时把一条 notice 上下文挂到下一步的邮箱，让模型立刻改回中文。
 *
 * 本包刻意不 import 任何模块：profile 里安装的 bundle 解析不到 DSH 的
 * `@deepseek-ai/*` 包，因此只使用 ctx 上的服务与事件，消息对象手工构造。
 *
 * @module @local/dsh-reasoning-language-cn
 */

/** Cordis 插件名。 */
export const name = 'reasoning-language-cn'

/** 依赖的系统提示服务；缺失时插件保持未激活，而不是抛错。 */
export const inject = ['systemPrompt']

/** 系统提示里的段名，稳定不变（会话日志按它记录段状态）。 */
const SECTION_NAME = 'reasoning-language:instruction'

/** 注入 notice 的消息来源；客户端据此把它渲染成上下文行而不是用户发言。 */
const NOTICE_KIND = 'reasoning-language'

/** 默认的开局指令，进入每一次请求的系统提示。 */
const DEFAULT_INSTRUCTION = [
  '# 推理语言',
  '',
  '- 你的思考（reasoning / thinking）必须始终使用简体中文书写，包括分析、计划、自我检查和对工具结果的判断。',
  '- 这条规则与用户用什么语言无关：即使用户用英文或其他语言提问，仍然用中文思考。',
  '- 思考中的代码、命令、文件路径、标识符、日志、报错原文和引用资料保持原样，不要翻译。',
  '- 用户明确要求改用其他语言思考时，以用户的要求为准。',
  '- 一旦发现自己的思考用了其他语言，不要解释也不要道歉，从当下这一步起直接改用简体中文继续思考。',
].join('\n')

/** 跑偏时注入的提醒；`{language}` 替换成判定出的语言，`{target}` 替换成目标语言。 */
const DEFAULT_REMINDER = [
  '【思考语言提醒】你上一步的思考主要使用了{language}，而不是{target}。',
  '请从这一步开始把 reasoning / thinking 全部改用{target}；代码、命令、路径、标识符和引用原文保持原样，不必翻译。',
  '如果用户在本会话里明确要求你用其他语言思考，以用户的要求为准，忽略本条提醒。',
].join('\n')

/** 去掉围栏代码块，代码里的英文或别的语言不算跑偏。 */
const CODE_FENCE = /```[\s\S]*?(?:```|$)/g

/** 去掉行内代码。 */
const INLINE_CODE = /`[^`\n]*`/g

/** 去掉长串标识符与路径（几乎不会出现在自然语言散文里）。 */
const LONG_IDENTIFIER = /[A-Za-z][A-Za-z0-9_$./\\-]{11,}/g

/** 去掉 markdown 引用块与表格行：引用原文通常保持原语言，不参与判定。 */
const QUOTE_LINE = /^[ \t]*>.*$/gm
const TABLE_LINE = /^[ \t]*\|.*$/gm

// 按书写系统统计字符数；同一批正则只配合 String.match 使用（match 自己重置 lastIndex）。
// 希腊字母不参与统计：中文技术思考里常把它们当变量名（α、β、λ），不是「在用希腊语写作」。
const HAN = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]|[\u{20000}-\u{3FFFF}]/gu
const LATIN = /[A-Za-z\u00C0-\u024F]/gu
const KANA = /[\u3040-\u30FF\u31F0-\u31FF]/gu
const HANGUL = /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF]/gu
const CYRILLIC = /[\u0400-\u04FF]/gu
const ARABIC = /[\u0600-\u06FF\u0750-\u077F]/gu
const HEBREW = /[\u0590-\u05FF]/gu
const THAI = /[\u0E00-\u0E7F]/gu
const DEVANAGARI = /[\u0900-\u097F]/gu

/** 判定阈值：可由插件 config 覆盖。 */
const DEFAULTS = {
  sectionOrder: 400,
  minReasoningLength: 16,
  minChineseRatio: 0.12,
  minOtherScriptRatio: 0.3,
  minOtherScriptChars: 12,
  maxRemindersPerTurn: 2,
  targetLanguage: '简体中文',
}

/** 统计一个全局正则在一段文本里命中的字符数。 */
function countMatches(pattern, text) {
  const found = text.match(pattern)
  return found === null ? 0 : found.length
}

/** 从各书写系统的计数里挑出最可能的语言名。 */
function languageName(counts) {
  const ranked = [
    [counts.kana, '日语'],
    [counts.hangul, '韩语'],
    [counts.cyrillic, '俄语'],
    [counts.arabic, '阿拉伯语'],
    [counts.hebrew, '希伯来语'],
    [counts.thai, '泰语'],
    [counts.devanagari, '印地语'],
  ].sort((left, right) => right[0] - left[0])
  return ranked[0][0] > 0 ? ranked[0][1] : '非中文'
}

/**
 * 判断一段思考文本是否脱离了中文。
 *
 * 先剔掉代码、长标识符、引用块和表格行，再按书写系统计数，最后判断：
 * 其他书写系统占比过高（日/韩/俄等）、完全没有汉字（含短英文快速路径）、
 * 汉字占比过低（英文主导的混写）。
 *
 * @param {string} raw - reasoning 文本。
 * @param {object} [limits] - 可选的阈值覆盖。
 * @returns {{drift: boolean, language: string, reason: string, han: number, latin: number, other: number, meaningful: number}}
 */
export function inspectReasoning(raw, limits = {}) {
  const options = { ...DEFAULTS, ...limits }
  const clean = String(raw ?? '')
    .replace(CODE_FENCE, ' ')
    .replace(INLINE_CODE, ' ')
    .replace(LONG_IDENTIFIER, ' ')
    .replace(QUOTE_LINE, ' ')
    .replace(TABLE_LINE, ' ')
  const counts = {
    han: countMatches(HAN, clean),
    latin: countMatches(LATIN, clean),
    kana: countMatches(KANA, clean),
    hangul: countMatches(HANGUL, clean),
    cyrillic: countMatches(CYRILLIC, clean),
    arabic: countMatches(ARABIC, clean),
    hebrew: countMatches(HEBREW, clean),
    thai: countMatches(THAI, clean),
    devanagari: countMatches(DEVANAGARI, clean),
  }
  const other = counts.kana + counts.hangul + counts.cyrillic
    + counts.arabic + counts.hebrew + counts.thai + counts.devanagari
  const meaningful = counts.han + counts.latin + other
  const base = { drift: false, language: '', ...counts, other, meaningful }

  // 没有任何可判定内容（空思考、纯符号）不判跑偏。
  if (meaningful === 0) return { ...base, reason: 'empty' }

  // 其他书写系统（假名、谚文、西里尔等）一出现就足以说明不是中文，不受长度下限约束。
  if (other >= options.minOtherScriptChars && other / meaningful >= options.minOtherScriptRatio) {
    return { ...base, drift: true, language: languageName(counts), reason: 'other-script' }
  }
  // 一个汉字都没有、却有若干拉丁字母：短英文思考同样要纠偏，因此不受长度下限约束。
  if (counts.han === 0 && counts.latin >= 6) {
    return { ...base, drift: true, language: '英语', reason: 'no-chinese' }
  }
  if (meaningful < options.minReasoningLength) return { ...base, reason: 'too-short' }
  if (counts.han / meaningful < options.minChineseRatio) {
    return { ...base, drift: true, language: '英语', reason: 'low-chinese-ratio' }
  }
  return { ...base, language: options.targetLanguage, reason: 'chinese' }
}

/** 读取一条 assistant 消息里的 reasoning 文本，content 缺失时回退到持久化流记录。 */
function reasoningText(data) {
  const parts = []
  const blocks = data?.message?.content
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (block?.type === 'reasoning' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  if (parts.length === 0 && Array.isArray(data?.stream)) {
    for (const record of data.stream) {
      if (record?.type === 'reasoning-chunks' && Array.isArray(record.texts)) {
        parts.push(record.texts.join(''))
      }
    }
  }
  return parts.join('\n')
}

/** 生成一个消息 id；浏览器的 crypto 优先，环境里没有时退化成时间戳加随机串。 */
function messageId() {
  const webCrypto = globalThis.crypto
  if (typeof webCrypto?.randomUUID === 'function') return webCrypto.randomUUID()
  return `notice-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 构造一条 notice 形态的 user 角色消息：模型看得到内容，界面按上下文行展示，
 * 不会伪装成用户发言。
 */
function createNotice(text, summary) {
  return {
    id: messageId(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: NOTICE_KIND, form: 'notice', summary },
  }
}

/** 合并用户配置与默认值，非法值一律回退到默认值。 */
function resolveOptions(config) {
  const given = config !== null && typeof config === 'object' ? config : {}
  const number = (value, fallback, minimum) => (
    typeof value === 'number' && Number.isFinite(value) && value >= minimum ? value : fallback
  )
  const text = (value, fallback) => (
    typeof value === 'string' && value.trim() !== '' ? value : fallback
  )
  return {
    instruction: text(given.instruction, DEFAULT_INSTRUCTION),
    reminder: text(given.reminder, DEFAULT_REMINDER),
    targetLanguage: text(given.targetLanguage, DEFAULTS.targetLanguage),
    sectionOrder: number(given.sectionOrder, DEFAULTS.sectionOrder, -100000),
    minReasoningLength: number(given.minReasoningLength, DEFAULTS.minReasoningLength, 1),
    minChineseRatio: number(given.minChineseRatio, DEFAULTS.minChineseRatio, 0),
    minOtherScriptRatio: number(given.minOtherScriptRatio, DEFAULTS.minOtherScriptRatio, 0),
    minOtherScriptChars: number(given.minOtherScriptChars, DEFAULTS.minOtherScriptChars, 1),
    maxRemindersPerTurn: number(given.maxRemindersPerTurn, DEFAULTS.maxRemindersPerTurn, 0),
    remindOnDrift: given.remindOnDrift !== false,
  }
}

/**
 * 安装两条能力。
 * @param {object} ctx - 插件上下文；注册的资源随它卸载。
 * @param {object} [config] - 插件 config（cordis.patch.yml 里的 `config`）。
 */
export function apply(ctx, config) {
  const options = resolveOptions(config)

  // 功能一：会话一开始的系统提示就带上中文思考指令。
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: options.sectionOrder,
    text: options.instruction,
  })

  // 每个会话最近一条 assistant 消息的思考语言判定，以及本轮已提醒次数。
  //
  // 0.3 起 Agent 的公开形状只有 `{ id }`（与 Session 同一个 id），post-execute 里拿不到
  // Session 对象，因此以这个 id 为键；agent/disposed 时清掉，条目数不随历史会话增长。
  const states = new Map()

  // 记录口径：assistant/message 提交后立即更新，工具执行前它一定是最新的一步。
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'assistant/message') return
    const data = event.data
    const previous = states.get(session.id)
    const turnChanged = previous === undefined || previous.turn !== data.turn
    const finding = inspectReasoning(reasoningText(data), options)
    states.set(session.id, {
      turn: data.turn,
      drift: finding.drift,
      language: finding.language || options.targetLanguage,
      reminders: turnChanged ? 0 : previous.reminders,
    })
  })

  // Agent 卸载时丢掉它的判定状态。
  ctx.on('agent/disposed', (payload) => {
    const id = payload?.agent?.id
    if (id !== undefined) states.delete(id)
  })

  // 功能二：思考跑偏时，把提醒挂到下一步的邮箱里。
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const notice = options.remindOnDrift ? reminderFor(exec) : undefined
    const downstream = await next()
    if (notice === undefined) return downstream
    return {
      ...downstream,
      additionalContexts: [notice, ...downstream.additionalContexts ?? []],
    }
  })

  /** 判断这次工具执行是否该带一条提醒；命中时同步扣掉本轮额度。 */
  function reminderFor(exec) {
    if (exec.parent !== undefined) return undefined // PTC 的内部派发不重复提醒
    const agent = exec.agent
    if (agent === undefined) return undefined
    const state = states.get(agent.id)
    if (state === undefined || !state.drift) return undefined
    if (state.reminders >= options.maxRemindersPerTurn) return undefined
    state.reminders += 1
    const text = options.reminder
      .replaceAll('{language}', state.language)
      .replaceAll('{target}', options.targetLanguage)
    const summary = `上一步思考用了${state.language}，已提示改用${options.targetLanguage}`
    return createNotice(text, summary)
  }
}
