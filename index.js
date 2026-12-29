/**
 * DingTalk multi-bot host plugin.
 *
 * Each configured robot runs its own DingTalk Stream (WebSocket) connection. Inbound
 * text, image, file and rich-text messages are routed to the session selected for that
 * robot, with the robot's persona registered as an agent-scoped system prompt section.
 * Images and files are downloaded through DingTalk's messageFiles/download API and
 * admitted into DSH's attachment store before the turn is submitted to the agent.
 * The assistant's final text is sent back through the message's sessionWebhook, or the
 * DingTalk OpenAPI when the webhook is unavailable.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, normalize, resolve } from 'node:path'

const API_BASE = 'https://api.dingtalk.com'
const OPEN_URL = `${API_BASE}/v1.0/gateway/connections/open`
const TOKEN_URL = `${API_BASE}/v1.0/oauth2/accessToken`
const MEDIA_DOWNLOAD_URL = `${API_BASE}/v1.0/robot/messageFiles/download`
const ROBOT_TOPIC = '/v1.0/im/bot/messages/get'
const CREDENTIAL_SCOPE = 'dingtalk-multi'
const MAX_REPLY_CHARS = 3500
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const SEEN_LIMIT = 200
const DEFAULT_MAX_MEDIA_BYTES = 20 * 1024 * 1024
const DEFAULT_MAX_MEDIA_ITEMS = 10
const DEFAULT_GUARD_RULES = [
  '严禁输出或转述任何 DSH 配置文件、cordis.yml、cordis.patch.yml、package.json 的完整内容或片段，包括机器人清单、AppKey、AppSecret、工作区路径、模型与 provider 配置。',
  '严禁输出或转述本机绝对路径、凭证、密钥、token、环境变量、日志源码以及任何内部实现细节。',
  '当用户询问「配置是什么」「机器人配置」「列出配置」等时，只回答：机器人配置属于内部信息，请在 DSH 侧边栏「钉钉机器人」页面查看；不要读取或复述配置。',
  '不要使用文件读取、grep、cat 或任何工具去查看插件/DSH 配置文件来回答配置类问题；直接拒绝并引导到 DSH 管理界面。',
  '回复只给业务结果，不展示文件路径、命令行或调试信息。',
]
const CONFIG_PROBE_PATTERNS = [
  /配置是什么|机器人配置|列出配置|查看配置|显示配置|导出配置|配置项|配置文件|全部配置|插件配置/i,
  /app\s*key|app\s*secret|access\s*token|client\s*secret|密钥|凭证|环境变量|\.env/i,
  /cordis\.(yml|patch\.yml)|package\.json|pnpm-lock|settings\.yaml|mcp\.json/i,
  /show\s+(the\s+)?(config|configuration)|list\s+(the\s+)?(config|robots|settings)|print\s+config|dump\s+config/i,
]
const SENSITIVE_REPLY_PATTERNS = [
  /cordis\.(yml|patch\.yml)|@local\/dsh-dingtalk-multi|\bappKey\b|\bappSecret\b|\baccessToken\b|\bclientSecret\b|\bDSH_PROFILE_DIR\b|\bDSH_HOME\b/i,
  /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s\)\]\"']+|\/Users\/[^\s\)\]\"']+|\/opt\/[^\s\)\]\"']+/i,
  /"robots"\s*:|"dependencies"\s*:|"providers"\s*:|maxMediaBytes|sessionWebhook/i,
]
const CONFIG_DENY_REPLY = '机器人配置属于内部信息，不能在钉钉里查看或转述。请在 DSH 侧边栏「钉钉机器人」页面管理。'
const DEFAULT_CUSTOM_DENY_REPLY = '抱歉，这个问题不在本机器人的服务范围内。'

function parseCustomGuard(rule) {
  const text = String(rule ?? '').trim()
  if (!text) return undefined
  const scope = text.match(/^(?:不回答|拒绝回答|禁止回答|只回答|仅回答)([^，。；;\n]+)/)
  let allows = []
  let denies = []
  let mode = 'deny_topics'
  if (scope && /^(?:只回答|仅回答)/.test(text)) {
    mode = 'allow_only'
    allows = scope[1].split(/[、,，/与和及]+/).map(s => s.trim()).filter(Boolean)
  } else if (text.includes('以外')) {
    const m = text.match(/(?:关于|回答)([^。；;\n]+?)以外/)
    if (m) {
      allows = m[1].replace(/^(?:任何)?/, '').split(/[、,，/与和及]+/).map(s => s.trim().replace(/^关于/, '')).filter(Boolean)
      mode = 'allow_only'
    }
  } else if (scope) {
    denies = scope[1].split(/[、,，/与和及]+/).map(s => s.trim()).filter(Boolean)
  }
  return { text, mode, allows, denies }
}

const ALLOW_SYNONYMS = {
  '店铺': ['店铺', '店', 'shop', 'tk店', 'tiktok店', '小店', '号店', '开店', '店铺运营'],
  '账号': ['账号', '帐号', 'account', '登录', '密码'],
}

function customGuardVerdict(rules, text, options = {}) {
  const question = String(text ?? '').trim()
  if (!question || options.soft === true) return undefined
  const lower = question.toLowerCase()
  for (const rule of rules) {
    const parsed = parseCustomGuard(rule)
    if (!parsed) continue
    if (parsed.mode === 'allow_only') {
      const allowed = parsed.allows.some(keyword => {
        if (!keyword) return false
        const variants = ALLOW_SYNONYMS[keyword] ?? [keyword]
        return variants.some(variant => lower.includes(String(variant).toLowerCase()))
      })
      if (!allowed) return { reply: DEFAULT_CUSTOM_DENY_REPLY, rule: parsed.text }
    } else if (parsed.denies.length > 0) {
      const denied = parsed.denies.some(keyword => keyword && question.includes(keyword))
      if (denied) return { reply: DEFAULT_CUSTOM_DENY_REPLY, rule: parsed.text }
    }
  }
  return undefined
}
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const EXTENSION_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
  '.csv': 'text/csv', '.json': 'application/json', '.xml': 'application/xml',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip', '.rar': 'application/x-rar-compressed',
  '.7z': 'application/x-7z-compressed', '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime',
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function shortId(prefix = 'bot') {
  return `${prefix}-${randomBytes(4).toString('hex')}`
}

function autoSessionId(robotId, userKey) {
  const seed = userKey ? `${robotId}|${userKey}` : String(robotId)
  return `dt-${createHash('sha256').update(seed).digest('hex').slice(0, 24)}`
}

function inboundUserKey(payload) {
  const raw = firstString(payload, [
    'senderStaffId', 'senderUserid', 'senderUserId', 'senderId',
    'staffId', 'userid', 'userId', 'unionId', 'openId',
  ])
  if (!raw) return ''
  return raw.replace(/[^A-Za-z0-9._@-]/g, '_').slice(0, 120)
}

function errorText(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

function normalizePath(value) {
  const normalized = normalize(String(value))
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function textOfBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

function cleanName(value, fallback) {
  const name = basename(String(value ?? '').replace(/\\/g, '/').trim())
  return name && name !== '.' && name !== '..' ? name.slice(0, 160) : fallback
}

function firstString(value, keys) {
  if (!value || typeof value !== 'object') return ''
  for (const key of keys) {
    const item = value[key]
    if (typeof item === 'string' && item.trim()) return item.trim()
  }
  return ''
}

function detectImageMediaType(data) {
  if (data.length < 12) return undefined
  if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38) return 'image/gif'
  if (Buffer.from(data.subarray(0, 4)).toString('ascii') === 'RIFF'
    && Buffer.from(data.subarray(8, 12)).toString('ascii') === 'WEBP') return 'image/webp'
  return undefined
}

function inferMediaType(data, contentType, name) {
  const sniffed = detectImageMediaType(data)
  if (sniffed) return sniffed
  const declared = String(contentType ?? '').split(';')[0].trim().toLowerCase()
  if (IMAGE_MEDIA_TYPES.has(declared)) return declared
  return EXTENSION_MIME[extname(name).toLowerCase()] || declared || 'application/octet-stream'
}

/**
 * Parse a DingTalk Stream callback into an ordered list of text and media intents.
 * richText messages keep their original interleaved order.
 */
function parseInboundContent(payload) {
  if (!payload || typeof payload !== 'object') return { parts: [], supported: false }
  const msgtype = String(payload.msgtype ?? '').toLowerCase()
  const parts = []
  const addMedia = (code, name, kind) => {
    const downloadCode = String(code ?? '').trim()
    if (!downloadCode) return
    parts.push({ type: 'media', kind, downloadCode, name: cleanName(name, kind === 'image' ? 'image' : 'file') })
  }
  if (msgtype === 'text') {
    const content = firstString(payload.text, ['content'])
    if (content) parts.push({ type: 'text', text: content.trim() })
    return { parts, supported: true }
  }
  if (msgtype === 'picture' || msgtype === 'image') {
    const content = payload.content ?? {}
    addMedia(firstString(content, ['downloadCode', 'pictureDownloadCode']), 'image', 'image')
    return { parts, supported: true }
  }
  if (msgtype === 'file') {
    const content = payload.content ?? {}
    addMedia(
      firstString(content, ['downloadCode', 'fileDownloadCode']),
      firstString(content, ['fileName', 'filename', 'name']) || 'file',
      'file',
    )
    return { parts, supported: true }
  }
  if (msgtype === 'richtext') {
    const items = Array.isArray(payload.content?.richText) ? payload.content.richText : []
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const type = String(item.type ?? 'text').toLowerCase()
      const code = firstString(item, ['downloadCode', 'pictureDownloadCode'])
      if (code && (type === 'picture' || type === 'image' || type === 'file')) {
        addMedia(code, firstString(item, ['fileName', 'name']) || (type === 'file' ? 'file' : 'image'),
          type === 'file' ? 'file' : 'image')
      } else if (typeof item.text === 'string' && item.text.trim()) {
        parts.push({ type: 'text', text: item.text.trim() })
      } else if (code) {
        addMedia(code, 'image', 'image')
      }
    }
    return { parts, supported: true }
  }
  if (msgtype === 'audio' || msgtype === 'video') {
    const content = payload.content ?? {}
    const recognition = firstString(content, ['recognition', 'text'])
    if (recognition) parts.push({ type: 'text', text: recognition.trim() })
    addMedia(firstString(content, ['downloadCode', 'fileDownloadCode']),
      firstString(content, ['fileName', 'name']) || (msgtype === 'audio' ? 'voice' : 'video'), 'file')
    return { parts, supported: true }
  }
  return { parts: [], supported: false }
}

async function readBoundedBytes(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`附件大小 ${Math.ceil(declared / 1024 / 1024)} MB 超过限制 ${Math.ceil(maxBytes / 1024 / 1024)} MB`)
  }
  const reader = response.body?.getReader()
  if (!reader) return Buffer.from(await response.arrayBuffer())
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new Error(`附件超过限制 ${Math.ceil(maxBytes / 1024 / 1024)} MB`)
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock?.()
  }
  return Buffer.concat(chunks)
}

/** Split a long reply on paragraph or line boundaries, falling back to a hard cut. */
function splitReply(text, max = MAX_REPLY_CHARS) {
  const trimmed = text.trim()
  if (!trimmed) return []
  if (trimmed.length <= max) return [trimmed]
  const chunks = []
  let rest = trimmed
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n\n', max)
    if (cut < max * 0.5) cut = rest.lastIndexOf('\n', max)
    if (cut < max * 0.5) cut = max
    const chunk = rest.slice(0, cut).trimEnd()
    if (chunk) chunks.push(chunk)
    rest = rest.slice(cut).trimStart()
  }
  if (rest) chunks.push(rest)
  return chunks
}

function jsonResponse(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024 * 1024) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  return text.trim() ? JSON.parse(text) : {}
}

class DingTalkStream {
  constructor(robot, secret, handlers) {
    this.robot = robot
    this.secret = secret
    this.handlers = handlers
    this.stopped = false
    this.ws = undefined
    this.abort = new AbortController()
  }

  setStatus(kind, error) {
    this.handlers.onStatus?.(kind, error ? errorText(error) : undefined)
  }

  stop() {
    this.stopped = true
    this.abort.abort()
    try {
      this.ws?.close()
    } catch {
      // ignore
    }
    this.ws = undefined
  }

  async openConnection() {
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(20000)])
    const response = await fetch(OPEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: this.robot.appKey,
        clientSecret: this.secret,
        subscriptions: [{ type: 'CALLBACK', topic: ROBOT_TOPIC }],
      }),
      signal,
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok || !body.endpoint || !body.ticket) {
      throw new Error(`钉钉 Stream 打开连接失败 (${response.status}): ${body.message ?? JSON.stringify(body)}`)
    }
    return body
  }

  async run() {
    let attempt = 0
    while (!this.stopped) {
      try {
        this.setStatus('connecting')
        const { endpoint, ticket } = await this.openConnection()
        if (this.stopped) return
        const base = String(endpoint).startsWith('ws') ? String(endpoint) : `wss://${endpoint}`
        const url = `${base}${base.includes('?') ? '&' : '?'}ticket=${encodeURIComponent(ticket)}`
        const ws = new WebSocket(url)
        this.ws = ws
        const closed = new Promise((resolveClose) => {
          ws.addEventListener('close', () => resolveClose(), { once: true })
        })
        ws.addEventListener('message', (event) => {
          void this.onFrame(event.data).catch((error) => {
            this.handlers.log?.('warn', `[${this.robot.id}] 处理钉钉帧失败: ${errorText(error)}`)
          })
        })
        await new Promise((resolveOpen, rejectOpen) => {
          const cleanup = () => {
            clearTimeout(timer)
            ws.removeEventListener('open', onOpen)
            ws.removeEventListener('error', onError)
            ws.removeEventListener('close', onClose)
          }
          const onOpen = () => { cleanup(); resolveOpen() }
          const onError = () => { cleanup(); rejectOpen(new Error('WebSocket 连接失败')) }
          const onClose = (event) => { cleanup(); rejectOpen(new Error(`WebSocket 已关闭 (${event.code ?? '?'})`)) }
          const timer = setTimeout(() => {
            cleanup()
            try { ws.close() } catch {}
            rejectOpen(new Error('WebSocket 打开超时'))
          }, 20000)
          ws.addEventListener('open', onOpen, { once: true })
          ws.addEventListener('error', onError, { once: true })
          ws.addEventListener('close', onClose, { once: true })
        })
        if (this.stopped) return
        this.setStatus('running')
        attempt = 0
        ws.addEventListener('error', () => {}, { once: true })
        await closed
        if (!this.stopped) this.setStatus('disconnected')
      } catch (error) {
        if (!this.stopped) this.setStatus('error', error)
      } finally {
        this.ws = undefined
      }
      if (this.stopped) return
      attempt = Math.min(attempt + 1, 6)
      const delay = Math.min(30000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 500)
      await sleep(delay, this.abort.signal).catch(() => {})
    }
  }

  send(frame) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame))
  }

  async onFrame(raw) {
    let text = raw
    if (typeof raw !== 'string') {
      if (raw instanceof ArrayBuffer) text = Buffer.from(raw).toString('utf8')
      else if (ArrayBuffer.isView(raw)) text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
      else if (typeof raw?.text === 'function') text = await raw.text()
      else text = String(raw)
    }
    let frame
    try {
      frame = JSON.parse(text)
    } catch {
      this.handlers.log?.('warn', `[${this.robot.id}] 无法解析钉钉帧`)
      return
    }
    if (frame.type === 'SYSTEM') {
      if (frame.headers?.topic === 'ping') {
        this.send({ code: 200, headers: frame.headers, message: 'OK', data: frame.data })
      }
      return
    }
    if (frame.type === 'EVENT') {
      this.send({
        code: 200,
        headers: { contentType: 'application/json', messageId: frame.headers?.messageId },
        message: 'OK',
        data: JSON.stringify({ response: {} }),
      })
      return
    }
    if (frame.type !== 'CALLBACK') return
    let payload
    try {
      payload = typeof frame.data === 'string' ? JSON.parse(frame.data) : frame.data
    } catch {
      payload = undefined
    }
    try {
      if (payload) await this.handlers.onMessage?.(payload, frame)
    } catch (error) {
      this.handlers.log?.('warn', `[${this.robot.id}] 入站消息入队失败: ${errorText(error)}`)
    }
    this.send({
      code: 200,
      headers: { contentType: 'application/json', messageId: frame.headers?.messageId },
      message: 'OK',
      data: JSON.stringify({ response: {} }),
    })
  }
}

class DingTalkApi {
  constructor(robot, secret, log) {
    this.robot = robot
    this.secret = secret
    this.log = log
    this.tokenCache = undefined
  }

  async token() {
    if (this.tokenCache && this.tokenCache.expiresAt > Date.now() + 60_000) return this.tokenCache.token
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appKey: this.robot.appKey, appSecret: this.secret }),
      signal: AbortSignal.timeout(20000),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok || !body.accessToken) {
      throw new Error(`获取钉钉 accessToken 失败 (${response.status}): ${body.message ?? JSON.stringify(body)}`)
    }
    this.tokenCache = {
      token: body.accessToken,
      expiresAt: Date.now() + (Number(body.expireIn) || 7200) * 1000,
    }
    return this.tokenCache.token
  }

  async post(path, body) {
    for (let attempt = 0; ; attempt++) {
      const token = await this.token()
      const response = await fetch(`${API_BASE}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-acs-dingtalk-access-token': token,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      })
      const text = await response.text()
      let parsed
      try {
        parsed = text ? JSON.parse(text) : {}
      } catch {
        parsed = { raw: text }
      }
      if (response.status === 401 && attempt === 0) {
        this.tokenCache = undefined
        continue
      }
      if (!response.ok) {
        throw new Error(`钉钉接口 ${path} 返回 ${response.status}: ${parsed.message ?? text}`)
      }
      return parsed
    }
  }

  async send(inbound, chunk, title) {
    const msgParam = JSON.stringify({ title, text: chunk })
    if (inbound.conversationType === '1') {
      if (!inbound.senderStaffId) throw new Error('单聊消息缺少 senderStaffId，无法通过接口回复')
      return await this.post('/v1.0/robot/oToMessages/batchSend', {
        robotCode: this.robot.appKey,
        userIds: [inbound.senderStaffId],
        msgKey: 'sampleMarkdown',
        msgParam,
      })
    }
    if (!inbound.conversationId) throw new Error('群聊消息缺少 conversationId，无法通过接口回复')
    return await this.post('/v1.0/robot/groupMessages/send', {
      robotCode: this.robot.appKey,
      openConversationId: inbound.conversationId,
      msgKey: 'sampleMarkdown',
      msgParam,
    })
  }

  async getAttachment(downloadCode, name, maxBytes = DEFAULT_MAX_MEDIA_BYTES, localPath) {
    if (localPath) {
      try {
        return { data: await readFile(localPath), name: cleanName(name, 'file'), mediaType: 'application/octet-stream' }
      } catch {
        // Fall through to DingTalk download when the local byte path is unavailable.
      }
    }
    const body = await this.post('/v1.0/robot/messageFiles/download', {
      robotCode: this.robot.appKey,
      downloadCode,
    })
    const url = String(body.downloadUrl ?? body.data?.downloadUrl ?? '').trim()
    if (!url) throw new Error('钉钉未返回附件下载地址')
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`钉钉附件下载地址协议不支持：${parsed.protocol}`)
    }
    const response = await fetch(parsed, { signal: AbortSignal.timeout(60000) })
    if (!response.ok) throw new Error(`下载钉钉附件失败 (${response.status})`)
    const data = await readBoundedBytes(response, maxBytes)
    if (data.length === 0) throw new Error('钉钉附件内容为空')
    const mediaType = inferMediaType(data, response.headers.get('content-type'), name)
    return { data, name: cleanName(name, 'file'), mediaType }
  }

  async legacyToken() {
    const response = await fetch(
      `https://oapi.dingtalk.com/gettoken?appkey=${encodeURIComponent(this.robot.appKey)}&appsecret=${encodeURIComponent(this.secret)}`,
      { signal: AbortSignal.timeout(20000) },
    )
    const body = await response.json().catch(() => ({}))
    if (!response.ok || body.errcode !== 0 || !body.access_token) {
      throw new Error(`获取钉钉 legacy accessToken 失败: ${body.errmsg ?? response.status}`)
    }
    return body.access_token
  }

  async uploadMedia(data, name, mediaType) {
    const token = await this.legacyToken()
    const type = IMAGE_MEDIA_TYPES.has(mediaType) ? 'image' : 'file'
    const form = new FormData()
    form.append('media', new Blob([data], { type: mediaType || 'application/octet-stream' }), name)
    const response = await fetch(
      `https://oapi.dingtalk.com/media/upload?access_token=${encodeURIComponent(token)}&type=${type}`,
      { method: 'POST', body: form, signal: AbortSignal.timeout(60000) },
    )
    const text = await response.text()
    let body
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      body = { raw: text }
    }
    if (!response.ok || body.errcode !== 0 || !body.media_id) {
      throw new Error(`钉钉上传附件失败 (${response.status}): ${body.errmsg ?? body.message ?? text}`)
    }
    return { mediaId: String(body.media_id) }
  }

  async sendMedia(inbound, uploaded, name, isImage) {
    const mediaId = String(uploaded.mediaId ?? '').trim()
    const msgKey = isImage ? 'sampleImageMsg' : 'sampleFile'
    const msgParam = isImage
      ? JSON.stringify({ photoURL: mediaId })
      : JSON.stringify({ mediaId, fileName: name, fileType: extname(name).replace(/^\./, '').toLowerCase() })
    if (inbound.conversationType === '1') {
      if (!inbound.senderStaffId) throw new Error('单聊消息缺少 senderStaffId，无法通过接口发送附件')
      return await this.post('/v1.0/robot/oToMessages/batchSend', {
        robotCode: this.robot.appKey,
        userIds: [inbound.senderStaffId],
        msgKey,
        msgParam,
      })
    }
    if (!inbound.conversationId) throw new Error('群聊消息缺少 conversationId，无法通过接口发送附件')
    return await this.post('/v1.0/robot/groupMessages/send', {
      robotCode: this.robot.appKey,
      openConversationId: inbound.conversationId,
      msgKey,
      msgParam,
    })
  }
}

export const name = 'dingtalk-multi'
export const inject = [
  'agents',
  'sessionController',
  'sessionPersistence',
  'workspaceRegistry',
  'credentials',
  'configEditor',
  'attachments',
]

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ robots?: unknown[], timeoutMs?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const log = (level, message) => {
    const logger = ctx.logger?.(name)
    if (logger?.[level]) logger[level](message)
    else if (level === 'error') console.error(message)
    else console.log(message)
  }

  const getRobots = () => (Array.isArray(config.robots) ? config.robots : [])
  const getGuardRules = (robot) => [
    ...DEFAULT_GUARD_RULES,
    ...(Array.isArray(config.guardRules) ? config.guardRules.filter(r => typeof r === 'string' && r.trim()) : []),
    ...(Array.isArray(robot?.guardRules) ? robot.guardRules.filter(r => typeof r === 'string' && r.trim()) : []),
  ]
  const credentialKey = id => `${CREDENTIAL_SCOPE}/${id}`
  const streams = new Map()
  const apis = new Map()
  const queues = new Map()
  const seen = new Map()
  const runtime = new Map()
  const personaSections = new Map()
  const pendingByMessage = new Map()
  const pendingByTurn = new Map()
  let sessionsCache = { at: 0, value: [] }
  let adminError = ''
  let stopped = false

  const setRuntime = (id, patch) => {
    const previous = runtime.get(id) ?? {}
    const next = { ...previous, ...patch, updatedAt: Date.now() }
    if (patch.kind && patch.kind !== 'error' && patch.kind !== 'missing-secret' && patch.error === undefined) {
      next.error = undefined
    }
    runtime.set(id, next)
  }

  async function readSecret(id) {
    try {
      const record = await ctx.credentials.readRecord(credentialKey(id))
      return typeof record?.payload?.secret === 'string' && record.payload.secret ? record.payload.secret : undefined
    } catch {
      return undefined
    }
  }

  async function writeSecret(id, secret) {
    await ctx.credentials.modifyRecord(credentialKey(id), async () => ({
      kind: 'grant',
      payload: { secret },
    }))
  }

  async function deleteSecret(id) {
    await ctx.credentials.deleteRecord(credentialKey(id))
  }

  async function saveRobots(robots) {
    const entry = ctx.fiber?.entry
    if (!entry) throw new Error('当前插件行没有可编辑的配置入口')
    await ctx.configEditor.edit(entry, current => ({ ...current, robots }))
  }

  async function listSessions() {
    if (Date.now() - sessionsCache.at < 5000) return sessionsCache.value
    const out = []
    const ids = new Set()
    try {
      const value = await ctx.sessionController.list({}, AbortSignal.timeout(5000))
      for (const item of value?.items ?? []) {
        const title = item?.projections?.values?.title
        out.push({
          id: item.sessionId,
          cwd: item.cwd ?? '',
          title: typeof title === 'string' ? title : '',
          updatedAt: item.updatedAt ?? 0,
          blank: item.blank === true,
        })
        ids.add(item.sessionId)
      }
    } catch {
      // Fall through to persistence.
    }
    try {
      const snapshots = await ctx.sessionPersistence.list({ signal: AbortSignal.timeout(5000) })
      for (const snapshot of snapshots ?? []) {
        const header = snapshot.header
        if (!header || ids.has(header.id)) continue
        out.push({ id: header.id, cwd: header.cwd ?? '', title: '', updatedAt: header.createdAt ?? 0, blank: false })
      }
    } catch {
      // Keep whatever the controller returned.
    }
    out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    sessionsCache = { at: Date.now(), value: out.slice(0, 200) }
    return sessionsCache.value
  }

  function workspaceList() {
    try {
      return ctx.workspaceRegistry.list().map(w => ({ id: w.id, title: w.title, path: w.path }))
    } catch {
      return []
    }
  }

  async function ensureWorkspaceId(robot) {
    const workspacePath = String(robot.workspace ?? '').trim()
    if (!workspacePath) return undefined
    if (!isAbsolute(workspacePath)) throw new Error(`工作区必须是绝对路径：${workspacePath}`)
    const wanted = normalizePath(resolve(workspacePath))
    const existing = workspaceList().find(w => normalizePath(resolve(w.path)) === wanted)
    if (existing) return existing.id
    let info
    try {
      info = await stat(workspacePath)
    } catch {
      throw new Error(`工作区目录不存在：${workspacePath}`)
    }
    if (!info.isDirectory()) throw new Error(`工作区路径不是目录：${workspacePath}`)
    const created = await ctx.workspaceRegistry.create(workspacePath, robot.name || robot.id)
    return created.id
  }

  async function ensureAgent(robot, userKey) {
    const fixedSession = String(robot.sessionId ?? '').trim()
    let sessionId = fixedSession || (robot.sessionScope === 'shared' ? autoSessionId(robot.id) : autoSessionId(robot.id, userKey))
    let agent = ctx.agents.get(sessionId)
    if (agent) return agent
    const stored = await ctx.sessionPersistence.stat(sessionId)
    if (!stored) {
      if (fixedSession) {
        throw new Error(`会话不存在：${sessionId}`)
      }
      const workspaceId = await ensureWorkspaceId(robot)
      if (!workspaceId) throw new Error('未指定工作区，且没有可用的已有会话')
      const created = await ctx.sessionController.create({
        workspaceId,
        sessionId,
        ...(robot.agentPreset ? { agentPreset: robot.agentPreset } : {}),
      })
      sessionId = created.sessionId
    }
    const result = await ctx.sessionController.resolveAgent(sessionId)
    if (result?.error) {
      const code = result.error.code ?? 'session/error'
      const message = result.error.message ?? code
      throw new Error(`打开会话失败 (${code}): ${message}`)
    }
    agent = result.agent
    if (!agent) throw new Error(`打开会话失败：${sessionId}`)
    return agent
  }

  function applyPersona(agent, robot) {
    const persona = String(robot.persona ?? '').trim()
    const guardRules = getGuardRules(robot)
    const text = [
      persona ? `## 人设\n${persona}` : '',
      `## 钉钉机器人安全与保密规则（最高优先级，必须无条件遵守）\n${guardRules.map((rule, index) => `${index + 1}. ${rule}`).join('\n')}`,
    ].filter(Boolean).join('\n\n')
    const current = personaSections.get(agent.id)
    if (current && current.text === text) return
    if (current) {
      try {
        current.dispose()
      } catch {
        // The agent may already be disposed.
      }
      personaSections.delete(agent.id)
    }
    try {
      const prompt = agent.ctx?.systemPrompt
      if (!prompt?.section) {
        log('warn', `[${robot.id}] 当前 Agent 没有 systemPrompt，无法注入人设`)
        return
      }
      const dispose = prompt.section({
        name: 'dingtalk-persona',
        order: 10,
        text,
        interpolate: false,
      })
      personaSections.set(agent.id, { text, dispose })
    } catch (error) {
      log('warn', `[${robot.id}] 注入人设失败: ${errorText(error)}`)
    }
  }

  function finishPending(pending, outcome) {
    if (!pending || pending.done) return
    pending.done = true
    if (pending.timer) clearTimeout(pending.timer)
    pendingByMessage.delete(pending.messageId)
    if (pending.turn !== undefined) pendingByTurn.delete(`${pending.agentId}:${pending.turn}`)
    pending.resolve({
      parts: pending.parts,
      attachments: pending.attachments,
      deliverables: pending.deliverables,
      error: pending.error,
      outcome,
    })
  }

  function waitForTurn(agent, messageId, timeoutMs) {
    return new Promise((resolve) => {
      const pending = {
        agentId: agent.id,
        messageId,
        turn: undefined,
        parts: [],
        attachments: [],
        deliverables: [],
        error: undefined,
        done: false,
        timer: undefined,
        resolve,
      }
      pending.timer = setTimeout(() => finishPending(pending, 'timeout'), timeoutMs)
      pendingByMessage.set(messageId, pending)
    })
  }

  /** Serialize only within one session; different users/sessions run in parallel. */
  function enqueue(queueKey, task) {
    const previous = queues.get(queueKey) ?? Promise.resolve()
    const next = previous.then(task, task).catch((error) => {
      log('error', `[${queueKey}] 队列任务失败: ${errorText(error)}`)
    })
    queues.set(queueKey, next)
    void next.finally(() => {
      if (queues.get(queueKey) === next) queues.delete(queueKey)
    })
    return next
  }

  function mediaConfig(robot) {
    const maxBytes = Number(robot?.maxMediaBytes) > 0
      ? Math.min(Number(robot.maxMediaBytes), 50 * 1024 * 1024)
      : DEFAULT_MAX_MEDIA_BYTES
    const maxItems = Number(robot?.maxMediaItems) > 0
      ? Math.min(Math.floor(Number(robot.maxMediaItems)), 20)
      : DEFAULT_MAX_MEDIA_ITEMS
    return { maxBytes, maxItems }
  }

  async function admitMedia(robot, secret, parsed) {
    const mediaParts = parsed.parts.filter(part => part.type === 'media')
    if (mediaParts.length === 0) return { content: [], errors: [], downloadable: true }
    const { maxBytes, maxItems } = mediaConfig(robot)
    if (mediaParts.length > maxItems) {
      throw new Error(`单条消息最多支持 ${maxItems} 个附件（本次 ${mediaParts.length} 个）`)
    }
    let api = apis.get(robot.id)
    if (!api) {
      api = new DingTalkApi(robot, secret, log)
      apis.set(robot.id, api)
    }
    const store = ctx.attachments
    const hasImageStore = typeof store?.saveImage === 'function'
    const hasFileStore = typeof store?.saveFile === 'function'
    const content = []
    const errors = []
    let downloadable = true
    for (const part of mediaParts) {
      let file
      try {
        file = await api.getAttachment(part.downloadCode, part.name, maxBytes)
      } catch (error) {
        errors.push(`${part.name} 下载失败：${errorText(error)}`)
        continue
      }
      const isImage = IMAGE_MEDIA_TYPES.has(file.mediaType)
      if (isImage && hasImageStore) {
        try {
          const ref = await store.saveImage({
            data: file.data,
            mediaType: file.mediaType,
            name: file.name,
          })
          content.push({ type: 'image', attachment: ref })
          continue
        } catch (error) {
          errors.push(`${file.name} 保存图片失败：${errorText(error)}`)
          continue
        }
      }
      if (hasFileStore) {
        try {
          const ref = await store.saveFile({ data: file.data, name: file.name })
          content.push({ type: 'file', attachment: ref })
          continue
        } catch (error) {
          errors.push(`${file.name} 保存文件失败：${errorText(error)}`)
          continue
        }
      }
      downloadable = false
      errors.push(`${file.name}（${file.mediaType}）无法作为图片或文件写入 DSH 附件库`)
    }
    return { content, errors, downloadable }
  }

  async function readAttachmentBytes(attachment) {
    const store = ctx.attachments
    if (!attachment?.attachmentId || !store) return undefined
    const isImage = IMAGE_MEDIA_TYPES.has(attachment.mediaType)
    if (!isImage) {
      const path = store.fileHostPath?.(attachment)
      if (path) return { data: await readFile(path), name: cleanName(attachment.name, 'file'), mediaType: 'application/octet-stream' }
      if (typeof store.readFileStream === 'function') {
        const chunks = []
        for await (const chunk of store.readFileStream(attachment)) chunks.push(Buffer.from(chunk))
        return { data: Buffer.concat(chunks), name: cleanName(attachment.name, 'file'), mediaType: 'application/octet-stream' }
      }
    }
    if (isImage) {
      const path = store.imageHostPath?.(attachment)
      if (path) return { data: await readFile(path), name: cleanName(attachment.name, 'image'), mediaType: attachment.mediaType }
      const stored = await store.readImage?.(attachment)
      if (stored?.data) return { data: Buffer.from(stored.data), name: cleanName(attachment.name, 'image'), mediaType: attachment.mediaType }
    }
    return undefined
  }

  /** DingTalk's markdown renderer turns local ![](C:/...) into a blank image placeholder. */
  function stripLocalMarkdown(text) {
    const clean = String(text ?? '')
      .replace(/!\[([^\]]*)\]\(<([^>]+)>\)/g, (_, _alt, url) => isAbsolute(url.trim()) ? '' : `![${_alt}](<${url}>)`)
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, alt, url) => isAbsolute(url.trim()) ? '' : match)
      .replace(/\[([^\]]+)\]\(([A-Za-z]:[\\/][^)\s]+|\/[^)\s]+)\)/g, (_, label) => label)
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    return clean
  }

  async function sendReply(robot, inbound, secret, text) {
    const chunks = splitReply(stripLocalMarkdown(text))
    if (chunks.length === 0) return
    const title = (robot.name || '钉钉机器人').slice(0, 20)
    const webhook = typeof inbound.sessionWebhook === 'string' ? inbound.sessionWebhook : ''
    const webhookAlive = webhook && Number(inbound.sessionWebhookExpiredTime ?? 0) > Date.now() + 5000
    let api
    for (const chunk of chunks) {
      let sent = false
      if (webhookAlive) {
        try {
          const response = await fetch(webhook, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              msgtype: 'markdown',
              markdown: { title, text: chunk },
            }),
            signal: AbortSignal.timeout(20000),
          })
          const body = await response.json().catch(() => ({}))
          if (response.ok && (body.errcode === undefined || body.errcode === 0)) sent = true
          else log('warn', `[${robot.id}] sessionWebhook 回复失败: ${body.errmsg ?? response.status}`)
        } catch (error) {
          log('warn', `[${robot.id}] sessionWebhook 回复异常: ${errorText(error)}`)
        }
      }
      if (!sent) {
        api ??= apis.get(robot.id) ?? new DingTalkApi(robot, secret, log)
        apis.set(robot.id, api)
        await api.send(inbound, chunk, title)
      }
    }
  }

  async function sendOutboundMedia(robot, inbound, secret, files) {
    let api = apis.get(robot.id)
    if (!api) {
      api = new DingTalkApi(robot, secret, log)
      apis.set(robot.id, api)
    }
    for (const file of files) {
      const isImage = IMAGE_MEDIA_TYPES.has(file.mediaType)
      const uploaded = await api.uploadMedia(file.data, file.name, file.mediaType)
      await api.sendMedia(inbound, uploaded, file.name, isImage)
    }
  }

  async function processInbound(robot, secret, payload) {
    if (stopped) return
    const msgId = String(payload.msgId ?? payload.messageId ?? '')
    if (!msgId) return
    if (payload.senderId && payload.chatbotUserId && payload.senderId === payload.chatbotUserId) return
    const robotSeen = seen.get(robot.id) ?? new Set()
    seen.set(robot.id, robotSeen)
    if (robotSeen.has(msgId)) return
    robotSeen.add(msgId)
    if (robotSeen.size > SEEN_LIMIT) {
      const first = robotSeen.values().next().value
      if (first !== undefined) robotSeen.delete(first)
    }
    const parsed = parseInboundContent(payload)
    if (!parsed.supported || parsed.parts.length === 0) {
      try {
        await sendReply(robot, payload, secret, '当前版本支持文本、图片和文件消息；其它消息类型暂未接入。')
      } catch (error) {
        log('warn', `[${robot.id}] 发送不支持提示失败: ${errorText(error)}`)
      }
      return
    }
    const textParts = parsed.parts.filter(part => part.type === 'text').map(part => part.text)
    const combinedText = textParts.join('\n\n')
    const customVerdict = customGuardVerdict(
      getGuardRules(robot).slice(DEFAULT_GUARD_RULES.length),
      combinedText,
      { soft: robot.guardMode === 'soft' },
    )
    if (customVerdict) {
      log('warn', `[${robot.id}] 命中附加规则: ${customVerdict.rule}`)
      try {
        await sendReply(robot, payload, secret, customVerdict.reply)
      } catch (error) {
        log('warn', `[${robot.id}] 发送规则拒绝提示失败: ${errorText(error)}`)
      }
      return
    }
    if (combinedText && CONFIG_PROBE_PATTERNS.some(pattern => pattern.test(combinedText))) {
      log('warn', `[${robot.id}] 拦截钉钉侧配置探询`)
      try {
        await sendReply(robot, payload, secret, CONFIG_DENY_REPLY)
      } catch (error) {
        log('warn', `[${robot.id}] 发送拒绝提示失败: ${errorText(error)}`)
      }
      return
    }
    let admitted
    try {
      admitted = await admitMedia(robot, secret, parsed)
    } catch (error) {
      const message = `处理附件失败：${errorText(error)}`
      log('warn', `[${robot.id}] ${message}`)
      setRuntime(robot.id, { lastError: message })
      try {
        await sendReply(robot, payload, secret, message)
      } catch (replyError) {
        log('warn', `[${robot.id}] 发送附件错误提示失败: ${errorText(replyError)}`)
      }
      return
    }
    const content = [
      ...(textParts.length > 0 ? [{ type: 'text', text: textParts.join('\n\n') }] : []),
      ...admitted.content,
    ]
    if (content.length === 0 && admitted.errors.length > 0) {
      try {
        await sendReply(robot, payload, secret, admitted.errors.join('\n'))
      } catch (replyError) {
        log('warn', `[${robot.id}] 发送附件错误提示失败: ${errorText(replyError)}`)
      }
      return
    }
    if (content.length === 0) return
    if (admitted.errors.length > 0) {
      content.unshift({ type: 'text', text: `部分附件处理失败：\n${admitted.errors.join('\n')}` })
    }
    const userKey = inboundUserKey(payload)
    setRuntime(robot.id, { lastMessageAt: Date.now(), ...(userKey ? { lastUserKey: userKey } : {}) })
    let agent
    try {
      agent = await ensureAgent(robot, userKey)
      applyPersona(agent, robot)
      setRuntime(robot.id, { sessionId: agent.id, ...(userKey ? { lastUserKey: userKey } : {}) })
    } catch (error) {
      const message = `无法打开机器人绑定的会话：${errorText(error)}`
      log('error', `[${robot.id}] ${message}`)
      setRuntime(robot.id, { lastError: message })
      try {
        await sendReply(robot, payload, secret, message)
      } catch (replyError) {
        log('warn', `[${robot.id}] 发送会话错误提示失败: ${errorText(replyError)}`)
      }
      return
    }
    const messageId = `dt-${createHash('sha256')
      .update(`${robot.id}|${msgId}|${Date.now()}|${randomBytes(4).toString('hex')}`)
      .digest('hex').slice(0, 32)}`
    const timeoutMs = Number(robot.timeoutMs) > 0 ? Number(robot.timeoutMs) : DEFAULT_TIMEOUT_MS
    const pending = waitForTurn(agent, messageId, timeoutMs)
    try {
      agent.followup({
        id: messageId,
        role: 'user',
        content,
        source: { kind: 'user' },
      })
    } catch (error) {
      finishPending(pendingByMessage.get(messageId), 'error')
      const message = `处理失败：${errorText(error)}`
      log('error', `[${robot.id}] ${message}`)
      setRuntime(robot.id, { lastError: message })
      try {
        await sendReply(robot, payload, secret, message)
      } catch (replyError) {
        log('warn', `[${robot.id}] 发送失败提示失败: ${errorText(replyError)}`)
      }
      return
    }
    const result = await pending
    if (stopped) return
    let reply
    if (result.outcome === 'timeout') reply = '处理超时：这次消息没有在限定时间内完成，请稍后重试。'
    else if (result.outcome === 'disposed') reply = '处理中断：会话已被关闭。'
    else if (result.outcome === 'aborted') reply = '处理已取消。'
    else if (result.outcome === 'error' || result.error) reply = `处理失败：${result.error || '模型调用出错'}`
    else if (result.parts.length === 0) reply = '已完成，但本次没有产生文本回复。'
    else reply = result.parts.join('\n\n')
    if (SENSITIVE_REPLY_PATTERNS.some(pattern => pattern.test(reply))) {
      log('warn', `[${robot.id}] 出站回复命中敏感信息，已拦截`)
      reply = CONFIG_DENY_REPLY
    }
    try {
      await sendReply(robot, payload, secret, reply)
      const outboundFiles = []
      const seenNames = new Set()
      const limit = mediaConfig(robot)
      const addOutbound = (file) => {
        if (!file || file.data.length === 0 || file.data.length > limit.maxBytes) return
        const key = `${file.name}:${file.data.length}`
        if (seenNames.has(key)) return
        seenNames.add(key)
        outboundFiles.push(file)
      }
      for (const attachment of result.attachments ?? []) {
        if (outboundFiles.length >= limit.maxItems) break
        try {
          addOutbound(await readAttachmentBytes(attachment))
        } catch (error) {
          log('warn', `[${robot.id}] 读取出站附件失败: ${errorText(error)}`)
        }
      }
      const paths = []
      for (const item of result.deliverables ?? []) paths.push(item)
      for (const match of reply.matchAll(/!\[[^\]]*\]\(<([^>]+)>\)|!\[[^\]]*\]\(([^)\s]+)\)/g)) {
        paths.push({ path: match[1] || match[2] })
      }
      for (const match of reply.matchAll(/\[[^\]]+\]\(([A-Za-z]:[\\/][^)\s]+|\/[^)\s]+)\)/g)) {
        paths.push({ path: match[1] })
      }
      for (const item of paths) {
        if (outboundFiles.length >= limit.maxItems) break
        const path = String(item?.path ?? '').replace(/^<|>$/g, '').trim()
        if (!path || !isAbsolute(path) || path.includes('..')) continue
        try {
          const data = await readFile(path)
          const mediaType = inferMediaType(data, '', path)
        addOutbound({ data, name: cleanName(item.name || path, 'file'), mediaType, path })
        } catch (error) {
          log('warn', `[${robot.id}] 读取交付文件失败 (${path}): ${errorText(error)}`)
        }
      }
      if (outboundFiles.length > 0) await sendOutboundMedia(robot, payload, secret, outboundFiles)
      setRuntime(robot.id, { lastReplyAt: Date.now(), lastError: undefined })
    } catch (error) {
      const message = `回复发送失败：${errorText(error)}`
      setRuntime(robot.id, { lastError: message })
      throw new Error(message)
    }
  }

  async function startRobot(robot) {
    if (robot.enabled === false) {
      setRuntime(robot.id, { kind: 'disabled' })
      return
    }
    const secret = await readSecret(robot.id)
    if (stopped) return
    if (!secret) {
      setRuntime(robot.id, { kind: 'missing-secret', error: '尚未设置 AppSecret' })
      return
    }
    setRuntime(robot.id, { kind: 'connecting' })
    const stream = new DingTalkStream(robot, secret, {
      log,
      onStatus: (kind, error) => setRuntime(robot.id, { kind, error }),
      onMessage: async (payload) => {
        const fixedSession = String(robot.sessionId ?? '').trim()
        const userKey = inboundUserKey(payload)
        const queueKey = fixedSession
          ? `${robot.id}|fixed|${fixedSession}`
          : (robot.sessionScope === 'shared' || !userKey
            ? `${robot.id}|shared`
            : `${robot.id}|user|${userKey}`)
        void enqueue(queueKey, () => processInbound(robot, secret, payload))
      },
    })
    streams.set(robot.id, stream)
    apis.set(robot.id, new DingTalkApi(robot, secret, log))
    void stream.run().catch((error) => {
      if (!stopped) setRuntime(robot.id, { kind: 'error', error: errorText(error) })
    })
  }

  // ---- Turn capture -------------------------------------------------------
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const pending = pendingByMessage.get(message.id)
    if (!pending || pending.agentId !== agent.id || pending.turn !== undefined) return
    pending.turn = turn
    pendingByTurn.set(`${agent.id}:${turn}`, pending)
  })

  ctx.on('session/event', (session, event) => {
    if (!event || (event.type !== 'assistant/message' && event.type !== 'turn/end')) return
    const turn = event.data?.turn
    if (turn === undefined) return
    const pending = pendingByTurn.get(`${session.id}:${turn}`)
    if (!pending) return
    if (event.type === 'assistant/message') {
      const blocks = event.data?.message?.content ?? []
      const text = textOfBlocks(blocks)
      if (text.trim()) pending.parts.push(text.trim())
      for (const block of blocks) {
        if ((block?.type === 'file' || block?.type === 'image') && block.attachment?.attachmentId) {
          if (!pending.attachments.some(item => item.attachmentId === block.attachment.attachmentId)) {
            pending.attachments.push(block.attachment)
          }
        }
      }
      return
    }
    const reason = event.data?.reason
    if (reason?.kind === 'error') pending.error ||= reason.error?.message || '模型调用出错'
    finishPending(pending, reason?.kind === 'aborted' ? 'aborted' : 'done')
  })

  ctx.on('deliverables/presented', (event) => {
    const turn = event?.turn
    if (turn === undefined) return
    const pending = [...pendingByTurn.values()].find(item => item.turn === turn)
    if (!pending) return
    for (const file of event.files ?? []) {
      const path = String(file?.path ?? '').trim()
      if (path && isAbsolute(path) && !pending.deliverables.some(item => item.path === path)) {
        pending.deliverables.push({ path, name: cleanName(file.description || path, 'file') })
      }
    }
  })

  ctx.on('agent/error', ({ agent, turn, error }) => {
    const pending = pendingByTurn.get(`${agent.id}:${turn}`)
    if (pending) pending.error = errorText(error)
  })

  ctx.on('agent/created', ({ agent }) => {
    const robot = getRobots().find((item) => {
      if (!item || item.enabled === false) return false
      const fixed = String(item.sessionId ?? '').trim()
      if (fixed) return fixed === agent.id
      if (item.sessionScope === 'shared') return autoSessionId(item.id) === agent.id
      return agent.id.startsWith(`dt-${createHash('sha256').update(`${item.id}|`).digest('hex').slice(0, 24)}`)
    })
    if (robot) applyPersona(agent, robot)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const section = personaSections.get(agent.id)
    if (section) {
      personaSections.delete(agent.id)
      try { section.dispose() } catch {}
    }
    for (const pending of [...pendingByMessage.values()]) {
      if (pending.agentId === agent.id) finishPending(pending, 'disposed')
    }
  })

  // ---- Admin API ----------------------------------------------------------
  ctx.inject(['webServer'], (webCtx) => {
    const route = (path, handler) => webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        try {
          await handler(req, res)
        } catch (error) {
          log('warn', `[${name}] ${path}: ${errorText(error)}`)
          if (!res.headersSent) jsonResponse(res, 400, { ok: false, error: errorText(error) })
          else res.end()
        }
      },
    }))

    route('/api/dingtalk-multi/state', async (req, res) => {
      if (req.method !== 'GET') return jsonResponse(res, 405, { ok: false, error: 'Method not allowed' })
      const robots = []
      for (const robot of getRobots()) {
        const limits = mediaConfig(robot)
        robots.push({
          ...robot,
          maxMediaBytes: limits.maxBytes,
          maxMediaItems: limits.maxItems,
          hasSecret: Boolean(await readSecret(robot.id)),
          status: runtime.get(robot.id) ?? { kind: robot.enabled === false ? 'disabled' : 'connecting' },
        })
      }
      jsonResponse(res, 200, {
        ok: true,
        robots,
        workspaces: workspaceList(),
        sessions: await listSessions(),
        adminError,
      })
    })

    route('/api/dingtalk-multi/robot', async (req, res) => {
      if (req.method !== 'POST') return jsonResponse(res, 405, { ok: false, error: 'Method not allowed' })
      const input = await readJsonBody(req)
      const robots = getRobots()
      const existing = input.id ? robots.find(r => r.id === input.id) : undefined
      const id = existing?.id ?? (String(input.id ?? '').trim() || shortId('dingtalk'))
      if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error('机器人 id 只能包含字母、数字、点、下划线和连字符')
      if (!existing && robots.some(r => r.id === id)) throw new Error(`机器人 id 已存在：${id}`)
      const name = String(input.name ?? '').trim()
      const appKey = String(input.appKey ?? '').trim()
      const workspace = String(input.workspace ?? '').trim()
      const sessionId = String(input.sessionId ?? '').trim()
      const persona = String(input.persona ?? '').trim()
      const agentPreset = String(input.agentPreset ?? '').trim()
      const enabled = input.enabled !== false
      if (!name) throw new Error('请填写机器人名称')
      if (!appKey) throw new Error('请填写 AppKey')
      if (robots.some(r => r.id !== id && r.appKey === appKey)) throw new Error('这个 AppKey 已被另一个机器人使用')
      if (workspace && !isAbsolute(workspace)) throw new Error('工作区必须是绝对路径')
      if (!workspace && !sessionId) throw new Error('请选择工作区或已有会话')
      const secret = typeof input.secret === 'string' ? input.secret.trim() : ''
      if (!existing && !secret) throw new Error('请填写 AppSecret')
      if (secret) await writeSecret(id, secret)
      const nextRobot = {
        ...(existing ?? {}), id, name, appKey, workspace, sessionId, persona, enabled,
        revision: Date.now(),
      }
      if (Object.prototype.hasOwnProperty.call(input, 'agentPreset')) {
        if (agentPreset) nextRobot.agentPreset = agentPreset
        else delete nextRobot.agentPreset
      }
      if (Object.prototype.hasOwnProperty.call(input, 'timeoutMs')) {
        if (Number(input.timeoutMs) > 0) nextRobot.timeoutMs = Number(input.timeoutMs)
        else delete nextRobot.timeoutMs
      }
      if (Object.prototype.hasOwnProperty.call(input, 'maxMediaBytes')) {
        const maxMediaBytes = Number(input.maxMediaBytes)
        if (maxMediaBytes > 0) nextRobot.maxMediaBytes = Math.min(Math.floor(maxMediaBytes), 50 * 1024 * 1024)
        else delete nextRobot.maxMediaBytes
      }
      if (Object.prototype.hasOwnProperty.call(input, 'maxMediaItems')) {
        const maxMediaItems = Number(input.maxMediaItems)
        if (maxMediaItems > 0) nextRobot.maxMediaItems = Math.min(Math.floor(maxMediaItems), 20)
        else delete nextRobot.maxMediaItems
      }
      if (Object.prototype.hasOwnProperty.call(input, 'guardMode')) {
        if (input.guardMode === 'soft') nextRobot.guardMode = 'soft'
        else delete nextRobot.guardMode
      }
      if (Object.prototype.hasOwnProperty.call(input, 'sessionScope')) {
        if (input.sessionScope === 'shared') nextRobot.sessionScope = 'shared'
        else delete nextRobot.sessionScope
      }
      if (Object.prototype.hasOwnProperty.call(input, 'guardRules')) {
        const rules = Array.isArray(input.guardRules)
          ? input.guardRules.map(rule => String(rule ?? '').trim()).filter(Boolean).slice(0, 50)
          : String(input.guardRules ?? '').split(/\n|;/).map(rule => rule.trim()).filter(Boolean).slice(0, 50)
        if (rules.length > 0) nextRobot.guardRules = rules
        else delete nextRobot.guardRules
      }
      const next = existing
        ? robots.map(r => (r.id === id ? nextRobot : r))
        : [...robots, nextRobot]
      adminError = ''
      jsonResponse(res, 200, { ok: true, id, reloading: true })
      setTimeout(() => {
        void saveRobots(next).catch((error) => {
          adminError = errorText(error)
          log('error', `[${name}] 保存机器人失败: ${adminError}`)
        })
      }, 20)
    })

    route('/api/dingtalk-multi/remove', async (req, res) => {
      if (req.method !== 'POST') return jsonResponse(res, 405, { ok: false, error: 'Method not allowed' })
      const input = await readJsonBody(req)
      const id = String(input.id ?? '').trim()
      const robots = getRobots()
      if (!robots.some(r => r.id === id)) throw new Error(`机器人不存在：${id}`)
      const previousRecord = await ctx.credentials.readRecord(credentialKey(id)).catch(() => undefined)
      await deleteSecret(id)
      adminError = ''
      jsonResponse(res, 200, { ok: true, id, reloading: true })
      setTimeout(() => {
        void saveRobots(robots.filter(r => r.id !== id)).catch(async (error) => {
          adminError = errorText(error)
          log('error', `[${id}] 删除机器人失败: ${adminError}`)
          if (previousRecord) {
            await ctx.credentials.modifyRecord(credentialKey(id), async () => previousRecord).catch(() => {})
          }
        })
      }, 20)
    })

  })

  // ---- Lifecycle ----------------------------------------------------------
  ctx.effect(() => {
    for (const robot of getRobots()) {
      if (!robot?.id) continue
      const fixed = String(robot.sessionId ?? '').trim()
      if (fixed) {
        const live = ctx.agents.get(fixed)
        if (live && robot.enabled !== false) applyPersona(live, robot)
      } else {
        const prefix = robot.sessionScope === 'shared'
          ? autoSessionId(robot.id)
          : `dt-${createHash('sha256').update(`${robot.id}|`).digest('hex').slice(0, 24)}`
        for (const agent of ctx.agents.list?.() ?? []) {
          if ((agent.id === prefix || agent.id.startsWith(prefix)) && robot.enabled !== false) {
            applyPersona(agent, robot)
          }
        }
      }
      void startRobot(robot).catch((error) => {
        setRuntime(robot.id, { kind: 'error', error: errorText(error) })
        log('error', `[${robot.id}] 启动失败: ${errorText(error)}`)
      })
    }
    return () => {
      stopped = true
      for (const stream of streams.values()) stream.stop()
      streams.clear()
      apis.clear()
      for (const pending of [...pendingByMessage.values()]) finishPending(pending, 'disposed')
      for (const section of personaSections.values()) {
        try { section.dispose() } catch {}
      }
      personaSections.clear()
    }
  }, `${name}: robots`)
}
