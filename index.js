/**
 * DingTalk multi-bot host plugin.
 *
 * Each configured robot runs its own DingTalk Stream (WebSocket) connection. An inbound
 * text message is routed to the session selected for that robot, with the robot's persona
 * registered as an agent-scoped system prompt section. The assistant's final text for the
 * turn is sent back through the message's sessionWebhook, or the DingTalk OpenAPI when the
 * webhook is unavailable.
 */
import { createHash, randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { isAbsolute, normalize, resolve } from 'node:path'

const API_BASE = 'https://api.dingtalk.com'
const OPEN_URL = `${API_BASE}/v1.0/gateway/connections/open`
const TOKEN_URL = `${API_BASE}/v1.0/oauth2/accessToken`
const ROBOT_TOPIC = '/v1.0/im/bot/messages/get'
const CREDENTIAL_SCOPE = 'dingtalk-multi'
const MAX_REPLY_CHARS = 3500
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const SEEN_LIMIT = 200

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

function autoSessionId(robotId) {
  return `dt-${createHash('sha256').update(String(robotId)).digest('hex').slice(0, 24)}`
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

function extractInboundText(payload) {
  if (!payload || typeof payload !== 'object') return { text: '', supported: false }
  if (payload.msgtype === 'text' && typeof payload.text?.content === 'string') {
    return { text: payload.text.content.trim(), supported: true }
  }
  if (payload.msgtype === 'richText' && Array.isArray(payload.content?.richText)) {
    const parts = []
    for (const item of payload.content.richText) {
      if (typeof item?.text === 'string') parts.push(item.text)
      else if (item?.type === 'picture' || item?.downloadCode) parts.push('[图片]')
    }
    return { text: parts.join('').trim(), supported: true }
  }
  return { text: '', supported: false }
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
}

export const name = 'dingtalk-multi'
export const inject = [
  'agents',
  'sessionController',
  'sessionPersistence',
  'workspaceRegistry',
  'credentials',
  'configEditor',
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

  async function ensureAgent(robot) {
    let sessionId = String(robot.sessionId ?? '').trim() || runtime.get(robot.id)?.sessionId || autoSessionId(robot.id)
    let agent = ctx.agents.get(sessionId)
    if (agent) return agent
    const stored = await ctx.sessionPersistence.stat(sessionId)
    if (!stored) {
      if (String(robot.sessionId ?? '').trim()) {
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
    const current = personaSections.get(agent.id)
    if (current && current.text === persona) return
    if (current) {
      try {
        current.dispose()
      } catch {
        // The agent may already be disposed.
      }
      personaSections.delete(agent.id)
    }
    if (!persona) return
    try {
      const prompt = agent.ctx?.systemPrompt
      if (!prompt?.section) {
        log('warn', `[${robot.id}] 当前 Agent 没有 systemPrompt，无法注入人设`)
        return
      }
      const dispose = prompt.section({
        name: 'dingtalk-persona',
        order: 10,
        text: persona,
        interpolate: false,
      })
      personaSections.set(agent.id, { text: persona, dispose })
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
        error: undefined,
        done: false,
        timer: undefined,
        resolve,
      }
      pending.timer = setTimeout(() => finishPending(pending, 'timeout'), timeoutMs)
      pendingByMessage.set(messageId, pending)
    })
  }

  function enqueue(robotId, task) {
    const previous = queues.get(robotId) ?? Promise.resolve()
    const next = previous.then(task, task).catch((error) => {
      log('error', `[${robotId}] 队列任务失败: ${errorText(error)}`)
    })
    queues.set(robotId, next)
    void next.finally(() => {
      if (queues.get(robotId) === next) queues.delete(robotId)
    })
    return next
  }

  async function sendReply(robot, inbound, secret, text) {
    const chunks = splitReply(text)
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
    const { text, supported } = extractInboundText(payload)
    if (!supported) {
      try {
        await sendReply(robot, payload, secret, '当前版本只处理文本消息；图片、文件和语音消息暂未接入。')
      } catch (error) {
        log('warn', `[${robot.id}] 发送不支持提示失败: ${errorText(error)}`)
      }
      return
    }
    if (!text) return
    setRuntime(robot.id, { lastMessageAt: Date.now() })
    let agent
    try {
      agent = await ensureAgent(robot)
      applyPersona(agent, robot)
      setRuntime(robot.id, { sessionId: agent.id })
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
        content: [{ type: 'text', text }],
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
    try {
      await sendReply(robot, payload, secret, reply)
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
        void enqueue(robot.id, () => processInbound(robot, secret, payload))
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
      const text = textOfBlocks(event.data?.message?.content)
      if (text.trim()) pending.parts.push(text.trim())
      return
    }
    const reason = event.data?.reason
    if (reason?.kind === 'error') pending.error ||= reason.error?.message || '模型调用出错'
    finishPending(pending, reason?.kind === 'aborted' ? 'aborted' : 'done')
  })

  ctx.on('agent/error', ({ agent, turn, error }) => {
    const pending = pendingByTurn.get(`${agent.id}:${turn}`)
    if (pending) pending.error = errorText(error)
  })

  ctx.on('agent/created', ({ agent }) => {
    const robot = getRobots().find((item) => {
      if (!item || item.enabled === false) return false
      const bound = String(item.sessionId ?? '').trim() || autoSessionId(item.id)
      return bound === agent.id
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
        robots.push({
          ...robot,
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
      const bound = String(robot.sessionId ?? '').trim() || autoSessionId(robot.id)
      const live = ctx.agents.get(bound)
      if (live && robot.enabled !== false) applyPersona(live, robot)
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
