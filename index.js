/**
 * @local/opencode-free-bridge
 *
 * 把 DSH 的 LLM 请求转接到本机正在运行的 OpenCode 桌面客户端服务：
 *   - 服务地址/密码从 ~/.local/state/opencode/service.json 动态读取（端口随客户端变化）；
 *   - 每次请求在 OpenCode 里新建一个临时会话，把 DSH 的系统提示与对话记录合成一段文本
 *     发给 /api/session/{id}/prompt，等 OpenCode 用它自己的免登录免费额度完成回复，再把
 *     reasoning / text / usage 转成 DSH 的 StreamChunk；会话用完即删除。
 *   - 流式：同时订阅本机 /api/event SSE，把 reasoning / text 增量实时转给 DSH；
 *     事件流不可用时退回 wait + 轮询 + 最终消息。
 *   - 识图：把 DSH 消息里的 image 附件通过宿主 attachments 服务读取成字节，作为
 *     data URL 附件随 prompt 一起发给 OpenCode；仅对声明支持 image 的模型上报识图能力。
 *   - 工具调用：DSH 工具定义通过提示协议交给模型；模型按协议输出 JSON 后转成 DSH 的
 *     tool-call 流式分块，由 DSH 执行工具并在下一轮把结果带回。创建会话时默认拒绝
 *     OpenCode 自带工具权限，避免模型在 OpenCode 侧直接执行动作。
 *   - 不向上游发任何 keyless 请求：免费通道的匿名身份、请求头、限额都由 OpenCode 客户端负责。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export const name = 'opencode-free-bridge'
export const inject = ['llm']

const ROUTE = 'opencode-free'
const ROUTE_LABEL = 'OpenCode 免费通道'
/** 实测不可用的免费模型，直接从选择列表过滤：muse 地区限制、tidepool 上游下线。 */
const EXCLUDED_MODELS = new Set(['muse-ember-1.1-free', 'tidepool-alpha-free'])
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
/**
 * 实测（2026-12-20）：给 OpenCode 会话传 [{ action: '*', resource: '*', effect: 'deny' }]
 * 会让 OpenCode 返回 429 FreeUsageLimitError（即使免费额度可用）；按工具名逐项拒绝则正常。
 * 因此这里只拒绝常见内置工具，不使用通配 '*'。
 */
const OPENCODE_DENIED_TOOLS = [
  'bash', 'shell', 'edit', 'write', 'read', 'glob', 'grep', 'list', 'apply_patch',
  'multiedit', 'notebookedit', 'ast_grep_search', 'ast_grep_replace', 'lsp', 'codesearch',
  'task', 'subagent', 'question', 'skill', 'browser', 'websearch', 'webfetch', 'web_search', 'fetch',
  'interview_submit_state', 'wait_for_user', 'task_report', 'task_status', 'task_cancel', 'task_reply',
  'marketplace_inspect', 'marketplace_manage', 'acp_run', 'external_directory',
]
const OPENCODE_TOOL_DENY_RULES = OPENCODE_DENIED_TOOLS.map(action => ({ action, resource: '*', effect: 'deny' }))
const MODEL_CACHE_MS = 15000
const DEFAULTS = {
  directory: '',
  requestTimeoutMs: 300000,
  maxTranscriptChars: 60000,
  streaming: true,
  tools: true,
  images: true,
  maxImages: 6,
  maxImageBytes: 20 * 1024 * 1024,
  maxToolSchemaChars: 24000,
  disableOpenCodeTools: true,
  serviceFile: '',
}

/** OpenCode 免费池的静态兜底目录：OpenCode 没启动或 /api/model 暂时取不到时仍能让模型出现在选择器里。 */
const FALLBACK_MODELS = [
  { id: 'deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash 1214 Free', contextWindow: 200000, maxTokens: 32000, input: ['text', 'image'] },
  { id: 'big-pickle', name: 'Big Pickle', contextWindow: 200000, maxTokens: 32000, input: ['text'] },
  { id: 'mimo-v2.6-flash-free', name: 'MiMo-V2.6-Flash Free', contextWindow: 200000, maxTokens: 32000, input: ['text', 'image', 'audio', 'video'] },
  { id: 'hy4-flash-free', name: 'Hy4 flash Free', contextWindow: 1048576, maxTokens: 65536, input: ['text', 'image'] },
  { id: 'nemotron-3.5-lightning-free', name: 'Nemotron 3.5 Lightning Free', contextWindow: 262144, maxTokens: 262144, input: ['text'] },
  { id: 'nemotron-3.5-super-vl-free', name: 'Nemotron 3.5 Super VL Free', contextWindow: 1048576, maxTokens: 131072, input: ['text', 'image'] },
  { id: 'flint-v1.1-free', name: 'Flint 1.1 Free', contextWindow: 262144, maxTokens: 262144, input: ['text'] },
  { id: 'iceman-free', name: 'Iceman Free', contextWindow: 262144, maxTokens: 131072, input: ['text'] },
  { id: 'subq-savant-1.4-free', name: 'SubQ Savant 1.4 Free', contextWindow: 4194304, maxTokens: 4194304, input: ['text', 'image', 'pdf'] },
]

class BridgeError extends Error {
  constructor(message, code, status) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

function serviceFile(config) {
  if (typeof config?.serviceFile === 'string' && config.serviceFile !== '') return config.serviceFile
  const fromEnv = process.env.OPENCODE_BRIDGE_SERVICE_FILE
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json')
}

function isLoopbackUrl(value) {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  } catch {
    return false
  }
}

function serviceInfo(config) {
  const file = serviceFile(config)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw new BridgeError(`读不到 OpenCode 本地服务信息（${file}）：${error.message}。请先启动 OpenCode 桌面版并打开过一次会话。`, 'TRANSPORT')
  }
  let info
  try {
    info = JSON.parse(raw)
  } catch (error) {
    throw new BridgeError(`OpenCode 本地服务信息不是合法 JSON：${error.message}`, 'TRANSPORT')
  }
  if (typeof info?.url !== 'string' || typeof info?.password !== 'string' || info.url === '' || info.password === '') {
    throw new BridgeError('OpenCode 本地服务信息缺少 url 或 password 字段', 'TRANSPORT')
  }
  const url = info.url.replace(/\/+$/, '')
  if (!isLoopbackUrl(url)) {
    throw new BridgeError(`OpenCode 本地服务地址不是本机回环地址（${url}），拒绝发送凭据。请检查 ${file}。`, 'TRANSPORT')
  }
  return { url, password: info.password }
}

function authHeader(info) {
  return { Authorization: 'Basic ' + Buffer.from('opencode:' + info.password).toString('base64') }
}

function authHeaders(info, hasBody) {
  const headers = authHeader(info)
  if (hasBody) headers['Content-Type'] = 'application/json'
  return headers
}

async function ocRequest(info, method, route, body, signal) {
  let response
  try {
    response = await fetch(info.url + route, {
      method,
      headers: authHeaders(info, body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    if (error?.name === 'TimeoutError') throw new BridgeError('请求 OpenCode 本地服务超时', 'TIMEOUT')
    throw new BridgeError(`连接 OpenCode 本地服务失败（${info.url}）：${error?.cause?.message || error?.message || error}`, 'TRANSPORT')
  }
  const text = await response.text()
  let data = null
  if (text !== '') {
    try { data = JSON.parse(text) } catch { data = null }
  }
  if (!response.ok) {
    const detail = data?.error?.message || data?.message || (text ? text.slice(0, 240) : '')
    const code = response.status === 429 ? 'RATE_LIMIT' : (response.status === 401 || response.status === 403 ? 'AUTH' : 'SERVER')
    throw new BridgeError(`OpenCode ${method} ${route} 返回 HTTP ${response.status}${detail ? '：' + detail : ''}`, code, response.status)
  }
  return data
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** 解析一个 SSE 事件块里的 data 行并尝试 JSON.parse；不是有效 JSON 时返回 undefined（忽略心跳等）。 */
function parseSseBlock(block) {
  let data = ''
  for (const line of block.split('\n')) {
    if (line.startsWith('data:')) data += line.slice(5).trim()
  }
  if (data === '') return undefined
  try { return JSON.parse(data) } catch { return undefined }
}

/** 把 OpenCode 的 /api/event SSE 响应解析成事件对象。 */
async function* sseEvents(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      // 先对整个累积缓冲做换行规范化再切分：\r 和 \n 可能被拆在两个 chunk 边界上。
      buffer = buffer.replace(/\r\n/g, '\n')
      let idx
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        const event = parseSseBlock(block)
        if (event !== undefined) yield event
      }
    }
    // 流结束时最后一块可能没有以空行收尾，也尝试解析一次。
    buffer = (buffer + decoder.decode()).replace(/\r\n/g, '\n')
    for (const block of buffer.split('\n\n')) {
      const event = parseSseBlock(block)
      if (event !== undefined) yield event
    }
  } finally {
    try { await reader.cancel() } catch { /* 连接已关闭 */ }
  }
}

async function waitForOpenCodeSession(info, sessionId, signal) {
  try {
    await ocRequest(info, 'POST', `/api/experimental/session/${encodeURIComponent(sessionId)}/wait`, undefined, signal)
  } catch (error) {
    if (signal?.aborted) throw error
    // wait 端点不可用时退回下面的轮询
  }
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('aborted')
    const state = await ocRequest(info, 'GET', `/api/session/${encodeURIComponent(sessionId)}`, undefined, signal)
    const session = state?.data ?? null
    const time = session?.time ?? {}
    if (session?.outcome !== undefined && session.outcome !== null && session.outcome !== '') return
    if (typeof time.idle === 'number' && (typeof time.busy !== 'number' || time.idle >= time.busy)) return
    await delay(350, signal)
  }
  throw new BridgeError('等待 OpenCode 回复超时', 'TIMEOUT')
}

function blockToText(block, imageStatus) {
  if (block === null || block === undefined) return ''
  if (typeof block === 'string') return block
  if (typeof block !== 'object') return ''
  switch (block.type) {
    case 'text':
    case 'input_text':
    case 'output_text':
      return typeof block.text === 'string' ? block.text : ''
    case 'reasoning':
      return typeof block.text === 'string' && block.text.trim() !== '' ? `[先前的思考]\n${block.text}` : ''
    case 'image': {
      const ref = block.attachment
      const imageName = typeof ref?.name === 'string' && ref.name !== '' ? ref.name : 'image'
      if (block.offloaded) return `[图片：${imageName}（已卸载为占位文本）]`
      const status = ref?.attachmentId ? imageStatus?.get?.(ref.attachmentId) : undefined
      if (status === 'attached') return `[图片：${imageName}（已作为附件发送给模型）]`
      if (status === 'unsupported') return `[图片：${imageName}（当前模型不支持图片输入，未发送）]`
      if (status === 'disabled') return `[图片：${imageName}（插件已禁用图片发送，未发送）]`
      if (status === 'too-large') return `[图片：${imageName}（超过大小限制，未发送）]`
      if (status === 'skipped') return `[图片：${imageName}（超过单次图片数量上限，未发送）]`
      if (status === 'unreadable') return `[图片：${imageName}（读取附件失败，未发送）]`
      if (status === 'unsupported-type') return `[图片：${imageName}（图片格式不支持，未发送）]`
      return `[图片：${imageName}（未能发送给模型）]`
    }
    case 'file':
      return '[文件（桥接通道不传文件）]'
    case 'tool-call': {
      let args = ''
      try { args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}) } catch { args = '' }
      return `[调用工具 ${typeof block.name === 'string' ? block.name : ''} ${String(args).slice(0, 1500)}]`
    }
    case 'tool-result':
      return `[工具结果]\n${contentToText(block.content, imageStatus)}`
    default:
      return typeof block.text === 'string' ? block.text : ''
  }
}

function contentToText(content, imageStatus) {
  if (content === null || content === undefined) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(block => blockToText(block, imageStatus)).filter(part => part !== '').join('\n')
  }
  if (typeof content === 'object') return blockToText(content, imageStatus)
  return String(content)
}

function roleLabel(role) {
  switch (role) {
    case 'assistant': return '助手'
    case 'tool': return '工具'
    case 'system':
    case 'developer': return '系统'
    default: return '用户'
  }
}

function buildToolsSection(tools, maxChars) {
  if (!Array.isArray(tools) || tools.length === 0) return ''
  const budget = Number(maxChars) > 0 ? Number(maxChars) : DEFAULTS.maxToolSchemaChars
  const parts = []
  let used = 0
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || tool.name === '') continue
    const description = typeof tool.description === 'string' ? tool.description.replace(/\s+/g, ' ').trim() : ''
    let parameters = ''
    try { parameters = JSON.stringify(tool.parameters ?? {}) } catch { parameters = '{}' }
    if (parameters.length > 6000) parameters = parameters.slice(0, 6000) + '…'
    const entry = `- name: ${tool.name}\n  description: ${description}\n  parameters: ${parameters}`
    if (used + entry.length > budget) {
      parts.push('- …（其余工具定义因长度限制省略）')
      break
    }
    parts.push(entry)
    used += entry.length
  }
  if (parts.length === 0) return ''
  return [
    '[DSH 工具调用协议]',
    '你可以调用下列 DeepSeek Harness 工具。不要使用你自身环境里的任何内置工具（终端、文件编辑、任务、浏览器等），也不要把工具调用包装成 Markdown 代码块。',
    '何时调用：当且仅当用户请求需要这些工具才能完成时，输出且只输出一个 JSON 对象，形如：',
    '{"tool_calls":[{"name":"<工具名>","arguments":{...}}]}',
    '一次可以调用多个工具；arguments 必须是符合 parameters 的 JSON 对象。如果不需要调用工具，就直接用正常文字回答。',
    '可用工具：',
    parts.join('\n'),
  ].join('\n')
}

function buildTranscript(options, config = {}) {
  const opts = typeof config === 'number' ? { maxChars: config } : (config ?? {})
  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : DEFAULTS.maxTranscriptChars
  const imageStatus = opts.imageStatus instanceof Map ? opts.imageStatus : null
  const toolsEnabled = opts.toolsEnabled !== false
  const tools = toolsEnabled && Array.isArray(options?.tools) ? options.tools : []
  const sections = []
  const system = contentToText(options?.system, imageStatus).trim()
  if (system !== '') sections.push('[系统指令]\n' + system)
  const messages = Array.isArray(options?.messages) ? options.messages : []
  const turns = []
  for (const message of messages) {
    const text = contentToText(message?.content, imageStatus).trim()
    if (text === '') continue
    const label = roleLabel(message?.role)
    if (message?.role === 'tool') {
      turns.push(`【${label}】\n[工具结果${message?.isError ? '（失败）' : ''}]\n${text}`)
    } else {
      turns.push(`【${label}】\n${text}`)
    }
  }
  if (turns.length > 0) sections.push('[对话记录]\n' + turns.join('\n\n'))
  const toolsSection = buildToolsSection(tools, opts.maxToolSchemaChars)
  if (toolsSection !== '') sections.push(toolsSection)
  const preamble = toolsSection !== ''
    ? '你正在通过 DeepSeek Harness 的本地桥接通道回答。你只负责直接回复最后一条用户消息，不要复述这段说明或对话记录。需要调用 DSH 工具时，严格按上面的协议只输出 JSON；否则输出正常文字。\n\n'
    : '你正在通过 DeepSeek Harness 的本地桥接通道回答。你无法调用工具，只能输出纯文本。请以助手身份直接回复最后一条用户消息，不要复述这段说明或对话记录。\n\n'
  let body = preamble + sections.join('\n\n')
  if (body.length > maxChars) {
    const marker = '\n\n…（中间内容因长度省略）…\n\n'
    const budget = maxChars - marker.length
    if (budget <= 0) {
      body = body.slice(0, maxChars)
    } else {
      // 头尾预算按 maxChars 自适应：默认（60000）时头部 3000 字符、其余留给尾部
      // （工具协议在尾部）；maxChars 很小时按 1:3 分配，保证总长不超过 maxChars。
      const headLen = Math.min(3000, Math.max(0, Math.floor(budget / 4)))
      const tailLen = budget - headLen
      body = body.slice(0, headLen) + marker + body.slice(-tailLen)
    }
  }
  return body
}

function freeChoices(data) {
  const list = Array.isArray(data?.data) ? data.data : []
  return list.filter(model => model
    && model.providerID === 'opencode'
    && model.enabled !== false
    && (model.status === undefined || model.status === 'active' || model.status === 'beta')
    && typeof model.id === 'string'
    && model.id !== ''
    && !EXCLUDED_MODELS.has(model.id))
}

/** 从模型输出文本里解析工具调用 JSON；不是合法协议时返回 null（当普通文本处理）。 */
function parseToolCalls(text, tools) {
  if (typeof text !== 'string' || text.trim() === '' || !Array.isArray(tools) || tools.length === 0) return null
  let raw = text.trim()
  const fence = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)
  if (fence) raw = fence[1].trim()
  if (raw[0] !== '{' && raw[0] !== '[') return null
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    try { parsed = JSON.parse(raw.slice(start, end + 1)) } catch { return null }
  }
  let candidates = []
  if (Array.isArray(parsed)) candidates = parsed
  else if (parsed && Array.isArray(parsed.tool_calls)) candidates = parsed.tool_calls
  else if (parsed && Array.isArray(parsed.calls)) candidates = parsed.calls
  else if (parsed && (parsed.name || parsed.tool || parsed.function)) candidates = [parsed]
  else return null
  const known = new Map(tools.map(tool => [tool.name, tool]))
  const calls = []
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null
    const fn = candidate.function && typeof candidate.function === 'object' ? candidate.function : candidate
    const callName = typeof fn.name === 'string' && fn.name !== '' ? fn.name : (typeof candidate.tool === 'string' ? candidate.tool : '')
    if (callName === '' || !known.has(callName)) return null
    let args = fn.arguments !== undefined ? fn.arguments : candidate.arguments
    if (args === undefined || args === null) args = {}
    if (typeof args === 'string') {
      try { args = JSON.parse(args) } catch { return null }
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return null
    calls.push({ name: callName, arguments: JSON.stringify(args) })
  }
  return calls.length > 0 ? calls : null
}

function usageFromTokens(tokens) {
  const cacheRead = tokens?.cache?.read ?? 0
  const cacheWrite = tokens?.cache?.write ?? 0
  const input = tokens?.input ?? 0
  const output = tokens?.output ?? 0
  const reasoning = tokens?.reasoning ?? 0
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + cacheRead + cacheWrite + output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: reasoning,
  }
}

function* reasoningBlockChunks(index, text) {
  yield { type: 'block-start', index, blockType: 'reasoning' }
  if (text !== '') yield { type: 'reasoning-delta', index, text }
  yield { type: 'block-end', index, block: { type: 'reasoning', text } }
}

function* textBlockChunks(index, text) {
  yield { type: 'block-start', index, blockType: 'text' }
  if (text !== '') yield { type: 'text-delta', index, text }
  yield { type: 'block-end', index, block: { type: 'text', text } }
}

function* toolCallChunks(calls, startIndex = 0) {
  let index = startIndex
  for (const call of calls) {
    const id = 'call_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24)
    yield { type: 'block-start', index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: call.arguments }
    yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: call.arguments } }
    index += 1
  }
}

function modalitiesFor(input, imagesEnabled) {
  if (imagesEnabled !== false && Array.isArray(input) && input.includes('image')) return ['text', 'image']
  return ['text']
}

class OpencodeFreeAdapter {
  constructor(config, options = {}) {
    this.config = { ...DEFAULTS, ...(config ?? {}) }
    this.resolveAttachments = typeof options.resolveAttachments === 'function' ? options.resolveAttachments : null
    this.modelCache = { at: 0, data: null }
  }

  providerInfo(provider) {
    return { id: provider, name: ROUTE_LABEL }
  }

  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 1,
      retryableCodes: Object.freeze(['TRANSPORT', 'TIMEOUT', 'SERVER']),
      backoff: Object.freeze({ initialDelayMs: 800, maxDelayMs: 4000, jitterRatio: 0.2 }),
    })
  }

  imageRequestPricing() {
    return undefined
  }

  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: options => this.stream(options),
    }
  }

  async fetchModels(signal) {
    if (this.modelCache.data && Date.now() - this.modelCache.at < MODEL_CACHE_MS) return this.modelCache.data
    const info = serviceInfo(this.config)
    const timeout = AbortSignal.timeout(8000)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const data = await ocRequest(info, 'GET', '/api/model', undefined, combined)
    const models = freeChoices(data)
    if (models.length > 0) this.modelCache = { at: Date.now(), data: models }
    return models
  }

  async modelCapabilities(model, signal) {
    try {
      const models = await this.fetchModels(signal)
      const found = models.find(candidate => candidate.id === model)
      if (found) {
        return {
          supportsImage: Array.isArray(found.capabilities?.input) && found.capabilities.input.includes('image'),
          contextWindow: found.limit?.context,
          maxTokens: found.limit?.output,
          name: found.name,
        }
      }
    } catch {
      // 目录暂时不可用时退回静态目录
    }
    const fallback = FALLBACK_MODELS.find(candidate => candidate.id === model)
    return {
      supportsImage: Array.isArray(fallback?.input) && fallback.input.includes('image'),
      contextWindow: fallback?.contextWindow,
      maxTokens: fallback?.maxTokens,
      name: fallback?.name,
    }
  }

  async listModels(provider) {
    try {
      const models = await this.fetchModels()
      if (models.length > 0) {
        return models.map(model => ({
          provider,
          id: model.id,
          name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
          description: `OpenCode 免登录免费额度 · 上下文 ${Math.round((model.limit?.context ?? 0) / 1000)}K`,
          inputModalities: modalitiesFor(model.capabilities?.input, this.config.images !== false),
        }))
      }
    } catch {
      // OpenCode 没运行或接口暂时不可用时退回静态目录
    }
    return FALLBACK_MODELS.map(model => ({
      provider,
      id: model.id,
      name: model.name,
      description: `OpenCode 免登录免费额度 · 上下文 ${Math.round(model.contextWindow / 1000)}K`,
      inputModalities: modalitiesFor(model.input, this.config.images !== false),
    }))
  }

  async resolveModel(provider, model, signal) {
    const found = await this.modelCapabilities(model, signal)
    const fallback = FALLBACK_MODELS.find(candidate => candidate.id === model)
    const contextWindow = found?.contextWindow || fallback?.contextWindow || 200000
    const maxTokens = found?.maxTokens || fallback?.maxTokens || 8192
    const supportsImage = Boolean(found?.supportsImage)
    return {
      provider,
      id: model,
      name: (typeof found?.name === 'string' && found.name !== '' ? found.name : fallback?.name) || model,
      inputModalities: this.config.images !== false && supportsImage ? ['text', 'image'] : ['text'],
      context: { contextWindow },
      defaultMaxTokens: Math.min(maxTokens, 16384),
      reasoning: {
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'medium', name: 'Medium' },
          { id: 'high', name: 'High' },
        ],
        defaultEffort: 'medium',
      },
    }
  }

  async collectImageFiles(options, { signal, supportsImage } = {}) {
    const imageStatus = new Map()
    const refs = []
    for (const message of Array.isArray(options?.messages) ? options.messages : []) {
      const content = message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block && block.type === 'image' && block.attachment && !block.offloaded) {
          const ref = block.attachment
          if (ref.attachmentId && !imageStatus.has(ref.attachmentId)) imageStatus.set(ref.attachmentId, 'pending')
          refs.push(ref)
        }
      }
    }
    if (refs.length === 0) return { files: [], imageStatus }
    if (this.config.images === false) {
      for (const id of imageStatus.keys()) imageStatus.set(id, 'disabled')
      return { files: [], imageStatus }
    }
    if (!supportsImage) {
      for (const id of imageStatus.keys()) imageStatus.set(id, 'unsupported')
      return { files: [], imageStatus }
    }
    const attachments = this.resolveAttachments?.()
    if (!attachments || typeof attachments.readImage !== 'function') {
      throw new BridgeError('当前模型支持图片输入，但宿主没有提供图片附件服务（attachments），无法把图片发送给 OpenCode。', 'UNSUPPORTED_CONTENT')
    }
    const maxImages = Number(this.config.maxImages) > 0 ? Number(this.config.maxImages) : DEFAULTS.maxImages
    const maxBytes = Number(this.config.maxImageBytes) > 0 ? Number(this.config.maxImageBytes) : DEFAULTS.maxImageBytes
    const unique = [...new Map(refs.filter(ref => ref.attachmentId).map(ref => [ref.attachmentId, ref])).values()]
    const chosen = unique.slice(-maxImages)
    for (const id of imageStatus.keys()) {
      if (!chosen.some(ref => ref.attachmentId === id)) imageStatus.set(id, 'skipped')
    }
    const files = []
    for (const ref of chosen) {
      try {
        if (Number(ref.bytes) > maxBytes) {
          imageStatus.set(ref.attachmentId, 'too-large')
          continue
        }
        const stored = await attachments.readImage(ref, signal)
        const raw = stored?.data
        const bytes = raw instanceof Uint8Array ? raw : (raw ? Buffer.from(raw) : null)
        if (!bytes || bytes.length === 0) {
          imageStatus.set(ref.attachmentId, 'unreadable')
          continue
        }
        if (bytes.length > maxBytes) {
          imageStatus.set(ref.attachmentId, 'too-large')
          continue
        }
        const mediaType = stored?.ref?.mediaType || ref.mediaType
        if (!ALLOWED_IMAGE_TYPES.has(mediaType)) {
          imageStatus.set(ref.attachmentId, 'unsupported-type')
          continue
        }
        files.push({
          uri: `data:${mediaType};base64,${Buffer.from(bytes).toString('base64')}`,
          name: typeof ref.name === 'string' && ref.name !== '' ? ref.name : 'image',
          description: `${mediaType}${ref.width && ref.height ? ` ${ref.width}x${ref.height}` : ''}`,
        })
        imageStatus.set(ref.attachmentId, 'attached')
      } catch (error) {
        if (signal?.aborted) throw error
        imageStatus.set(ref.attachmentId, 'unreadable')
      }
    }
    return { files, imageStatus }
  }

  async *stream(options) {
    const signal = options.signal
    const aborted = () => ({ type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } })
    const failed = (message, code) => ({ type: 'finish', reason: { kind: 'error', failure: { message, code: typeof code === 'string' ? code : 'SERVER' } } })
    if (signal?.aborted) {
      yield aborted()
      return
    }

    const timeoutMs = Number(this.config.requestTimeoutMs) > 0 ? Number(this.config.requestTimeoutMs) : DEFAULTS.requestTimeoutMs
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const toolProtocolEnabled = this.config.tools !== false && Array.isArray(options.tools) && options.tools.length > 0
    const maxChars = Number(this.config.maxTranscriptChars) > 0 ? Number(this.config.maxTranscriptChars) : DEFAULTS.maxTranscriptChars

    let info = null
    let sessionId = null
    let sseAbort = null
    let nextIndex = 0
    let toolCalls = []
    let emittedContent = false
    let terminal = false
    let eventFailure = null
    let stepTokens = null
    let stepFinish = null
    const textStates = new Map()
    const reasoningStates = new Map()

    function* startTextStream(state) {
      if (state.started) return
      state.started = true
      state.mode = 'stream'
      state.index = nextIndex++
      yield { type: 'block-start', index: state.index, blockType: 'text' }
      if (state.buffer !== '') {
        emittedContent = true
        yield { type: 'text-delta', index: state.index, text: state.buffer }
      }
    }

    function* finalizeTextState(state, finalText) {
      if (state.closed) return
      const text = typeof finalText === 'string' ? finalText : state.buffer
      if (state.mode === 'stream' && state.started) {
        state.closed = true
        if (text.length > state.buffer.length && text.startsWith(state.buffer)) {
          const extra = text.slice(state.buffer.length)
          if (extra !== '') {
            state.buffer = text
            emittedContent = true
            yield { type: 'text-delta', index: state.index, text: extra }
          }
        }
        yield { type: 'block-end', index: state.index, block: { type: 'text', text } }
        return
      }
      state.closed = true
      if (text.trim() === '') return
      const calls = toolProtocolEnabled ? parseToolCalls(text, options.tools) : null
      if (calls) {
        toolCalls.push(...calls)
        return
      }
      state.started = true
      state.mode = 'stream'
      state.index = nextIndex++
      state.buffer = text
      emittedContent = true
      yield { type: 'block-start', index: state.index, blockType: 'text' }
      yield { type: 'text-delta', index: state.index, text }
      yield { type: 'block-end', index: state.index, block: { type: 'text', text } }
    }

    try {
      info = serviceInfo(this.config)
      const supportsImage = (await this.modelCapabilities(options.model, combined)).supportsImage
      const imagePlan = await this.collectImageFiles(options, { signal: combined, supportsImage })
      const transcript = buildTranscript(options, {
        maxChars,
        toolsEnabled: this.config.tools !== false,
        maxToolSchemaChars: this.config.maxToolSchemaChars,
        imageStatus: imagePlan.imageStatus,
      })

      const sessionBody = {
        title: 'DSH bridge',
        model: { providerID: 'opencode', id: options.model },
        location: { directory: typeof this.config.directory === 'string' && this.config.directory !== '' ? this.config.directory : os.homedir() },
      }
      if (this.config.disableOpenCodeTools !== false) {
        sessionBody.permissions = OPENCODE_TOOL_DENY_RULES
      }
      const created = await ocRequest(info, 'POST', '/api/session', sessionBody, combined)
      sessionId = created?.data?.id
      if (typeof sessionId !== 'string' || sessionId === '') throw new BridgeError('OpenCode 没有返回会话 id', 'SERVER')

      // 先建立事件流再发 prompt，避免漏掉首 token。
      let sseResponse = null
      if (this.config.streaming !== false) {
        try {
          sseAbort = new AbortController()
          const sseSignal = AbortSignal.any([combined, sseAbort.signal])
          const response = await fetch(info.url + '/api/event', {
            headers: { ...authHeader(info), Accept: 'text/event-stream' },
            signal: sseSignal,
          })
          if (response.ok && (response.headers.get('content-type') || '').includes('text/event-stream')) {
            sseResponse = response
          } else {
            try { await response.body?.cancel() } catch { /* ignore */ }
            sseAbort.abort()
            sseAbort = null
          }
        } catch (error) {
          if (combined.aborted) throw error
          sseAbort?.abort()
          sseAbort = null
        }
      }

      const promptBody = { text: transcript }
      if (imagePlan.files.length > 0) promptBody.files = imagePlan.files
      await ocRequest(info, 'POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, promptBody, combined)

      if (sseResponse) {
        try {
          for await (const event of sseEvents(sseResponse)) {
            const type = event?.type
            const data = event?.data
            if (type === 'session.idle') {
              if (data?.sessionID === sessionId || (!data?.sessionID && data?.id === sessionId)) {
                terminal = true
                break
              }
              continue
            }
            if (!data || typeof data !== 'object' || data.sessionID !== sessionId) continue

            if (type === 'session.reasoning.started' || type === 'session.reasoning.delta' || type === 'session.reasoning.ended') {
              const key = `reasoning:${data.assistantMessageID ?? ''}:${data.ordinal ?? 0}`
              let state = reasoningStates.get(key)
              if (!state) {
                state = { index: nextIndex++, text: '', started: false, closed: false }
                reasoningStates.set(key, state)
              }
              if (!state.started) {
                state.started = true
                yield { type: 'block-start', index: state.index, blockType: 'reasoning' }
              }
              if (type === 'session.reasoning.delta' && typeof data.delta === 'string' && data.delta !== '') {
                state.text += data.delta
                emittedContent = true
                yield { type: 'reasoning-delta', index: state.index, text: data.delta }
              } else if (type === 'session.reasoning.ended' && !state.closed) {
                const finalText = typeof data.text === 'string' ? data.text : state.text
                if (state.text === '' && finalText !== '') {
                  state.text = finalText
                  emittedContent = true
                  yield { type: 'reasoning-delta', index: state.index, text: finalText }
                }
                state.closed = true
                yield { type: 'block-end', index: state.index, block: { type: 'reasoning', text: finalText } }
              }
              continue
            }

            if (type === 'session.text.started' || type === 'session.text.delta' || type === 'session.text.ended') {
              const key = `text:${data.assistantMessageID ?? ''}:${data.ordinal ?? 0}`
              let state = textStates.get(key)
              if (!state) {
                state = { index: null, started: false, closed: false, buffer: '', mode: 'undecided' }
                textStates.set(key, state)
              }
              if (type === 'session.text.delta' && typeof data.delta === 'string' && data.delta !== '') {
                state.buffer += data.delta
                if (state.mode === 'stream') {
                  emittedContent = true
                  yield { type: 'text-delta', index: state.index, text: data.delta }
                } else if (state.mode === 'undecided') {
                  if (!toolProtocolEnabled) {
                    yield* startTextStream(state)
                  } else {
                    const clean = state.buffer.replace(/^\s+/, '')
                    if (clean !== '') {
                      if (clean[0] !== '{' && clean[0] !== '`') yield* startTextStream(state)
                      else state.mode = 'buffer'
                    }
                  }
                }
              } else if (type === 'session.text.ended') {
                yield* finalizeTextState(state, typeof data.text === 'string' ? data.text : state.buffer)
              }
              continue
            }

            if (type === 'session.step.ended') {
              if (data.tokens && typeof data.tokens === 'object') stepTokens = data.tokens
              if (typeof data.finish === 'string') stepFinish = data.finish
              else if (typeof data.rawFinish === 'string') stepFinish = data.rawFinish
              continue
            }

            if (type === 'session.step.failed') {
              eventFailure = data.error || data
              continue
            }

            if (type === 'session.execution.succeeded') {
              terminal = true
              break
            }
            if (type === 'session.execution.failed') {
              terminal = true
              eventFailure = data.error || eventFailure || data
              break
            }
            if (type === 'session.execution.interrupted') {
              terminal = true
              break
            }
          }
        } catch (error) {
          if (signal?.aborted || timeoutSignal.aborted) throw error
          // 事件流中断：继续走下面的 wait + 轮询兜底
        } finally {
          try { sseAbort?.abort() } catch { /* ignore */ }
          sseAbort = null
        }
      }

      if (signal?.aborted) {
        yield aborted()
        return
      }
      if (timeoutSignal.aborted) {
        yield failed(`等待 OpenCode 回复超时（${Math.round(timeoutMs / 1000)} 秒）`, 'TIMEOUT')
        return
      }

      if (!terminal) {
        await waitForOpenCodeSession(info, sessionId, combined)
        terminal = true
      }

      // 收尾事件流里没有 ended 的块。
      for (const state of reasoningStates.values()) {
        if (!state.closed && state.started) {
          state.closed = true
          yield { type: 'block-end', index: state.index, block: { type: 'reasoning', text: state.text } }
        }
      }
      for (const state of textStates.values()) {
        if (!state.closed) yield* finalizeTextState(state, state.buffer)
      }

      let latest = null
      try {
        const messageResult = await ocRequest(info, 'GET', `/api/session/${encodeURIComponent(sessionId)}/message`, undefined, combined)
        const messages = Array.isArray(messageResult?.data) ? messageResult.data : []
        const assistants = messages
          .filter(message => message?.type === 'assistant')
          .sort((left, right) => (left?.time?.created ?? 0) - (right?.time?.created ?? 0))
        latest = assistants[assistants.length - 1] ?? null
      } catch (error) {
        if (signal?.aborted || timeoutSignal.aborted) throw error
        latest = null
      }

      if (latest && (latest.finish === 'error' || latest.error)) {
        const err = latest.error || {}
        const message = err.message || err.type || 'OpenCode 返回了错误'
        const status = Number(err.status) || undefined
        const retryAfterMs = Number(err.retryAfterMs)
        const code = /limit|quota|rate|usage|too many/i.test(message)
          ? 'RATE_LIMIT'
          : (status === 401 || status === 403 || err.type === 'provider.auth' ? 'AUTH' : 'SERVER')
        let failureMessage = message
        if (code === 'RATE_LIMIT' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
          const minutes = Math.max(1, Math.ceil(retryAfterMs / 60000))
          failureMessage = `OpenCode 免费额度已用尽，约 ${minutes} 分钟后恢复（原始错误：${message}）。也可以在 OpenCode 中连接其他 provider 或订阅 OpenCode Go，或先切换到其他模型。`
        }
        const failure = { message: failureMessage, code }
        if (status !== undefined) failure.status = status
        if (Number.isFinite(retryAfterMs)) failure.providerRetryAfterMs = retryAfterMs
        yield { type: 'finish', reason: { kind: 'error', failure } }
        return
      }

      // 事件流不可用（或中途断开）且没有输出过任何内容时，用最终消息兜底。
      if (!emittedContent && toolCalls.length === 0 && latest) {
        const blocks = Array.isArray(latest.content) ? latest.content : []
        const reasoning = blocks.filter(block => block?.type === 'reasoning' && typeof block.text === 'string').map(block => block.text).join('\n')
        const text = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
        if (reasoning.trim() !== '') {
          yield* reasoningBlockChunks(nextIndex++, reasoning)
          emittedContent = true
        }
        if (text.trim() !== '') {
          const calls = toolProtocolEnabled ? parseToolCalls(text, options.tools) : null
          if (calls) {
            toolCalls.push(...calls)
          } else {
            yield* textBlockChunks(nextIndex++, text)
            emittedContent = true
          }
        }
      }

      if (!emittedContent && toolCalls.length === 0) {
        if (eventFailure) {
          const message = eventFailure.message || eventFailure.error?.message || 'OpenCode 执行失败'
          const code = /limit|quota|rate|usage|too many/i.test(message) ? 'RATE_LIMIT' : 'SERVER'
          yield failed(message, code)
        } else {
          yield failed('OpenCode 会话已结束，但没有找到助手回复', 'EMPTY_RESPONSE')
        }
        return
      }

      if (toolCalls.length > 0) {
        yield* toolCallChunks(toolCalls, nextIndex)
        nextIndex += toolCalls.length
      }

      const tokens = latest?.tokens ?? stepTokens
      if (tokens && typeof tokens === 'object') {
        yield { type: 'usage', usage: usageFromTokens(tokens) }
      }

      let finishReason
      if (toolCalls.length > 0) {
        finishReason = { kind: 'tool-calls' }
      } else {
        const raw = latest?.rawFinish ?? latest?.finish ?? stepFinish
        finishReason = raw === 'length' || raw === 'max-tokens' ? { kind: 'max-tokens' } : { kind: 'stop' }
      }
      yield { type: 'finish', reason: finishReason }
    } catch (error) {
      if (signal?.aborted) {
        yield aborted()
      } else if (timeoutSignal.aborted) {
        yield failed(`等待 OpenCode 回复超时（${Math.round(timeoutMs / 1000)} 秒）`, 'TIMEOUT')
      } else if (error instanceof BridgeError) {
        yield failed(error.message, error.code)
      } else {
        yield failed(`OpenCode 桥接失败：${error?.message || error}`, 'SERVER')
      }
    } finally {
      try { sseAbort?.abort() } catch { /* ignore */ }
      if (typeof sessionId === 'string' && sessionId !== '' && info) {
        if (signal?.aborted) {
          try { await ocRequest(info, 'POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, undefined, AbortSignal.timeout(3000)) } catch { /* 尽力中断 */ }
        }
        try { await ocRequest(info, 'DELETE', `/api/session/${encodeURIComponent(sessionId)}`, undefined, AbortSignal.timeout(5000)) } catch { /* 清理失败不影响结果 */ }
      }
    }
  }
}

export function apply(ctx, config) {
  const adapter = new OpencodeFreeAdapter(config, {
    resolveAttachments: () => ctx.get?.('attachments') ?? ctx.attachments ?? null,
  })
  const registration = ctx.llm.registerAdapter([ROUTE], adapter)
  ctx.llm.registerConfigurableProviders?.([
    { provider: ROUTE, displayName: ROUTE_LABEL, settingsNs: ctx.fiber?.entry?.options?.id ?? name, settingsPath: [] },
  ])
  ctx.effect(() => () => { registration() }, 'opencode-free-bridge: adapter route')
}

export {
  OpencodeFreeAdapter,
  buildTranscript,
  buildToolsSection,
  parseToolCalls,
  freeChoices,
  serviceInfo,
  isLoopbackUrl,
  usageFromTokens,
  FALLBACK_MODELS,
  ROUTE,
}
