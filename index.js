/**
 * dsh-video-channel — Host-only native video input for DeepSeek Harness.
 *
 * DSH's message vocabulary is text and image only, and a file attachment becomes
 * a path handle before any adapter sees it. This plugin runs a loopback
 * OpenAI-compatible proxy: point the provider's baseURL at it, and outgoing
 * chat bodies get their video handles / `@path` mentions rewritten into
 * `video_url` content parts before the request is forwarded upstream.
 *
 * Nothing is sampled, transcoded, or transcribed: the endpoint's own media
 * pipeline receives the original bytes.
 *
 * Settings live in `$DSH_HOME/video-channel/settings.json`; environment
 * overrides DVC_UPSTREAM / DVC_PORT / DVC_HOST / DVC_MODELS / DVC_MAX_BYTES
 * exist for tests and quick experiments.
 */
import http from 'node:http'
import https from 'node:https'
import { createHash } from 'node:crypto'
import { promises as fsp, readFileSync } from 'node:fs'
import { extname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import { homedir } from 'node:os'

export const name = 'video-channel'

/**
 * The version this process actually loaded. Printed at startup and written to
 * the JSONL log so "which build is running on that machine?" never has to be
 * guessed from behaviour again (a stale copy was indistinguishable before).
 */
export const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
  } catch {
    return 'unknown'
  }
})()

const MEDIA_HINT =
  'Native video is attached directly as video_url content parts in this conversation; ' +
  'inspect those parts directly.'

const VIDEO_EXTENSIONS = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.ogv': 'video/ogg',
  '.3gp': 'video/3gpp',
}

const FILE_HANDLE = /\[File ("(?:[^"\\]|\\.)*") \((\d+) bytes, sha256:([0-9a-fA-F]{8})\): verbatim read-only copy saved at ("(?:[^"\\]|\\.)*")\.[\s\S]*?\]/g
const MENTION = /@(?:"([^"\n]+)"|([^\s@]+))/g
const CWD_LINE = /Current working directory: ("(?:[^"\\]|\\.)*")/g
const TRAILING_PUNCT = /[.,;:!?，。；：！？、）】》>]+$/
const HOP_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
  'accept-encoding',
])

export function dshHome(env = process.env) {
  return env.DSH_HOME && env.DSH_HOME.length > 0 ? env.DSH_HOME : join(homedir(), '.dsh')
}

export function settingsPath(env = process.env) {
  return join(dshHome(env), 'video-channel', 'settings.json')
}

export function normalizeSettings(raw = {}, env = process.env) {
  const settings = {
    // fetch = zero-config: rewrite inside the DSH process by wrapping globalThis.fetch
    // (works with whatever baseURL the provider already has, local or tunnel).
    // proxy = the loopback listener for non-DSH clients / advanced setups.
    mode: String(env.DVC_MODE ?? raw.mode ?? 'both'),
    upstream: String(env.DVC_UPSTREAM ?? raw.upstream ?? 'http://127.0.0.1:8088'),
    listenHost: String(env.DVC_HOST ?? raw.listenHost ?? '127.0.0.1'),
    listenPort: Number(env.DVC_PORT ?? raw.listenPort ?? 8799),
    models: Array.isArray(raw.models) ? raw.models.map(String) : [],
    maxInlineBytes: Number(env.DVC_MAX_BYTES ?? raw.maxInlineBytes ?? 128 * 1024 * 1024),
    maxBodyBytes: Number(raw.maxBodyBytes ?? 256 * 1024 * 1024),
    // Sampling hints forwarded on each video part (llama.cpp/Basalt read them).
    // Default 0: this channel is a serialiser, not a sampler — how many frames a
    // video becomes is the endpoint's decision. Long-video recipes (e.g. the
    // 256-picture cap of one local engine) belong in settings, not in defaults.
    maxFrames: Number(env.DVC_MAX_FRAMES ?? raw.maxFrames ?? 0),
    fps: Number(env.DVC_FPS ?? raw.fps ?? 0),
    // `@path` in prose is a *reference* ("here is the file"), not "show me the
    // video". Only attachment handles are rewritten by default so the two
    // intents stay distinguishable; `auto` also turns mentions into video input.
    mentions: String(env.DVC_MENTIONS ?? raw.mentions ?? 'off'),
    // A chat-completions provider is stateless: it receives the whole history on
    // every model step of a turn. Re-injecting the video on every step made the
    // endpoint decode (and bill) the same media at each step - an agent turn of
    // 20 steps sent a 10.7 MB video 20 times, exploding first-token latency.
    // `once` (default) injects the video only while the message that carries it
    // has no assistant/tool reply behind it yet, i.e. on the step that answers
    // the user; later steps get the normal file handle (with the source path).
    // `every-step` restores the old behaviour for endpoints that cannot keep
    // context without the media.
    resend: String(env.DVC_RESEND ?? raw.resend ?? 'once'),
    // Inject a provenance note: duration/frame coverage and the source path, so
    // the model knows it sees sampled frames and can ask for a zoomed read.
    coverageNote: env.DVC_COVERAGE_NOTE === '0' ? false : raw.coverageNote !== false,
    extensions: { ...VIDEO_EXTENSIONS, ...(raw.extensions ?? {}) },
    logFile: raw.logFile ?? null,
  }
  if (!['fetch', 'proxy', 'both'].includes(settings.mode)) settings.mode = 'both'
  if (!Number.isFinite(settings.listenPort) || settings.listenPort < 0) settings.listenPort = 8799
  if (!Number.isFinite(settings.maxFrames) || settings.maxFrames < 4) settings.maxFrames = 0
  if (settings.maxFrames > 768) settings.maxFrames = 768
  if (!['off', 'auto'].includes(settings.mentions)) settings.mentions = 'off'
  if (!['once', 'every-step'].includes(settings.resend)) settings.resend = 'once'
  if (!Number.isFinite(settings.fps) || settings.fps < 0) settings.fps = 0
  if (settings.fps > 60) settings.fps = 60
  return settings
}

export async function loadSettings(env = process.env) {
  let raw = {}
  try {
    raw = JSON.parse(await fsp.readFile(settingsPath(env), 'utf8'))
  } catch {
    /* absent settings mean defaults */
  }
  const settings = normalizeSettings(raw, env)
  if (env.DVC_MODELS) settings.models = env.DVC_MODELS.split(',').map((id) => id.trim()).filter(Boolean)
  return settings
}

/** A regex capture of a quoted JSON string includes its quotes; decode it. */
function unquoted(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value
  }
}

function findCwd(messages) {
  for (const message of messages ?? []) {
    const content = message?.content
    const texts = typeof content === 'string' ? [content] : Array.isArray(content) ? content.filter((part) => part?.type === 'text').map((part) => part.text) : []
    for (const text of texts) {
      if (typeof text !== 'string') continue
      const re = new RegExp(CWD_LINE.source, 'g')
      const match = re.exec(text)
      if (match) return unquoted(match[1])
    }
  }
  return undefined
}

/**
 * Best-effort duration for MP4/MOV (mvhd box), so the injected note can tell
 * the model how much of the timeline one sampled frame covers. No ffprobe.
 */
export async function probeDurationSeconds(path) {
  if (!['.mp4', '.m4v', '.mov'].includes(extname(path).toLowerCase())) return undefined
  let handle
  try {
    handle = await fsp.open(path, 'r')
    const size = (await handle.stat()).size
    const readBox = async (offset, length) => {
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, offset)
      return buffer
    }
    const window = 4 * 1024 * 1024
    const headLen = Math.min(size, window)
    let buffer = await readBox(0, headLen)
    let index = buffer.indexOf('mvhd')
    if (index < 0 && size > headLen) {
      const tailLen = Math.min(size - headLen, window)
      buffer = await readBox(size - tailLen, tailLen)
      index = buffer.indexOf('mvhd')
    }
    if (index < 0 || index + 32 > buffer.length) return undefined
    // `index` points at the box TYPE (`mvhd`); the box starts 4 bytes earlier.
    if (buffer[index + 4] === 1) {
      const timescale = buffer.readUInt32BE(index + 24)
      const duration = Number(buffer.readBigUInt64BE(index + 28))
      return timescale > 0 && duration > 0 ? duration / timescale : undefined
    }
    const timescale = buffer.readUInt32BE(index + 16)
    const duration = buffer.readUInt32BE(index + 20)
    return timescale > 0 && duration > 0 ? duration / timescale : undefined
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function videoPartFor(spec, settings, verifyIdentity) {
  const path = spec.path
  if (typeof path !== 'string' || path.length === 0) return { text: '[video attachment omitted: no path]' }
  const mime = settings.extensions[extname(path).toLowerCase()]
  const label = spec.name ?? path
  if (mime === undefined) return { text: `[video attachment ${label} omitted: not a configured video format]` }
  let stat
  try {
    stat = await fsp.stat(path)
  } catch {
    return { text: `[video attachment ${label} omitted: file not found]` }
  }
  if (!stat.isFile()) return { text: `[video attachment ${label} omitted: not a regular file]` }
  if (stat.size > settings.maxInlineBytes) {
    return { text: `[video attachment ${label} omitted: ${stat.size} bytes exceeds the ${settings.maxInlineBytes}-byte inline limit]` }
  }
  let bytes
  try {
    bytes = await fsp.readFile(path)
  } catch {
    return { text: `[video attachment ${label} omitted: unreadable]` }
  }
  if (verifyIdentity) {
    if (Number.isFinite(spec.bytes) && spec.bytes !== bytes.length) {
      return { text: `[video attachment ${label} omitted: size mismatch (handle says ${spec.bytes} bytes, file has ${bytes.length})]` }
    }
    if (typeof spec.sha === 'string' && spec.sha.length > 0) {
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (!digest.startsWith(spec.sha.toLowerCase())) {
        return { text: `[video attachment ${label} omitted: sha256 mismatch]` }
      }
    }
  }
  const hint = {}
  if (settings.maxFrames > 0) hint.max_frames = settings.maxFrames
  if (settings.fps > 0) hint.fps = settings.fps
  const media = { name: label, path, bytes: bytes.length, durationSec: await probeDurationSeconds(path) }
  return { part: { type: 'video_url', video_url: { url: `data:${mime};base64,${bytes.toString('base64')}` }, ...hint }, media }
}

async function rewriteMentionSegment(segment, info, settings, media) {
  // Disabled by default: an `@` reference is not an instruction to show a video.
  if (settings.mentions !== 'auto') return { parts: [{ type: 'text', text: segment }], changed: false }
  const parts = []
  let changed = false
  let last = 0
  const re = new RegExp(MENTION.source, 'g')
  let match
  while ((match = re.exec(segment)) !== null) {
    const raw = match[1] ?? match[2]
    const candidate = raw.replace(TRAILING_PUNCT, '')
    let resolved
    if (isAbsolute(candidate)) resolved = candidate
    else if (info.cwd) resolved = resolvePath(info.cwd, candidate)
    else resolved = undefined
    if (resolved === undefined || settings.extensions[extname(resolved).toLowerCase()] === undefined) continue
    const result = await videoPartFor({ path: resolved, name: candidate }, settings, false)
    const before = segment.slice(last, match.index)
    if (before.length > 0) parts.push({ type: 'text', text: before })
    if (result.part !== undefined) {
      parts.push(result.part)
      if (result.media !== undefined) media.push(result.media)
    } else {
      // A video mention we could not attach (missing file, oversize, unreadable):
      // leave a visible note in its place, mirroring the file-handle branch, so a
      // dropped file is never silent.
      parts.push({ type: 'text', text: result.text })
    }
    last = match.index + match[0].length
    changed = true
  }
  const tail = segment.slice(last)
  if (tail.length > 0) parts.push({ type: 'text', text: tail })
  return { parts, changed }
}

async function rewriteContent(text, info, settings, media) {
  const parts = []
  let changed = false
  let last = 0
  const re = new RegExp(FILE_HANDLE.source, 'g')
  let match
  while ((match = re.exec(text)) !== null) {
    const segment = await rewriteMentionSegment(text.slice(last, match.index), info, settings, media)
    if (segment.changed) changed = true
    parts.push(...segment.parts)
    const spec = {
      name: unquoted(match[1]),
      bytes: Number(match[2]),
      sha: match[3],
      path: unquoted(match[4]),
    }
    const result = await videoPartFor(spec, settings, true)
    if (result.part !== undefined) {
      parts.push(result.part)
      if (result.media !== undefined) media.push(result.media)
      changed = true
    } else if (settings.extensions[extname(spec.path).toLowerCase()] !== undefined) {
      // A declared video handle we could not attach: leave a visible note in its
      // place so the model knows a file was dropped, and the user sees why.
      parts.push({ type: 'text', text: result.text })
      changed = true
    } else {
      // Not a configured video format: keep the original handle text untouched.
      parts.push({ type: 'text', text: match[0] })
    }
    last = match.index + match[0].length
  }
  const tail = await rewriteMentionSegment(text.slice(last), info, settings, media)
  if (tail.changed) changed = true
  parts.push(...tail.parts)
  if (!changed) return { parts: [{ type: 'text', text }], changed: false }
  return { parts: parts.filter((part) => part.type !== 'text' || part.text.length > 0), changed: true }
}

function coverageNote(media, settings) {
  if (settings.coverageNote === false || media.length === 0) return undefined
  const lines = media.map((item) => {
    const duration = item.durationSec ? `${item.durationSec.toFixed(1)}s` : 'duration unknown'
    const sampling =
      settings.maxFrames > 0
        ? `at most ${settings.maxFrames} frames${item.durationSec ? ` (~1 frame every ${(item.durationSec / settings.maxFrames).toFixed(2)}s)` : ''}`
        : 'endpoint-default sampling'
    return `${item.name ?? item.path} (${duration}, ${sampling}), source path ${item.path}`
  })
  return `[Video input note: ${lines.join('; ')}. ${MEDIA_HINT} You see sampled frames, not every frame.]`
}

function appendNote(message, note) {
  if (message === undefined || note === undefined) return
  const content = message.content
  if (typeof content === 'string') {
    message.content = [{ type: 'text', text: content }, { type: 'text', text: note }]
    return
  }
  if (Array.isArray(content)) content.push({ type: 'text', text: note })
}

/**
 * Rewrite one parsed chat-completions body in place.
 * @param {any} request parsed chat-completions body
 * @param {any} settings normalized plugin settings
 * @param {{videoCapable?: boolean}} options capability of the target model
 * @returns {Promise<{changed: boolean, request: any, media: any[], videoCapable: boolean}>}
 */
export async function rewriteRequestBody(request, settings, options = {}) {
  const messages = request?.messages
  if (!Array.isArray(messages)) return { changed: false, request, media: [], videoCapable: true }
  // The endpoint does not declare video input: change nothing at all. The file
  // handle/path reaches the model exactly as any other file would, and whatever
  // tooling the agent preset has is the preset's business, not this channel's.
  if (options.videoCapable === false) return { changed: false, request, media: [], videoCapable: false }
  if (settings.models.length > 0 && !settings.models.includes(String(request.model))) {
    return { changed: false, request, media: [], videoCapable: true }
  }
  const info = { cwd: findCwd(messages) }
  const media = []
  // A chat-completions body carries the whole history on every model step. A
  // message's turn is still "open" when no assistant/tool reply sits behind it
  // yet: that is the first (and, with retries, the repeated) request after the
  // user sent it. With `resend: once` only open messages are expanded into
  // video parts; the rest keep DSH's file handle verbatim, so later steps of
  // the same turn (and later turns) neither re-upload nor re-decode the media.
  const open = new Array(messages.length)
  let replied = false
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    open[index] = !replied
    const role = messages[index]?.role
    if (role === 'assistant' || role === 'tool' || role === 'function') replied = true
  }
  const injectOpen = settings.resend === 'every-step'
  let changed = false
  let injected
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    if (!injectOpen && !open[index]) continue
    const content = message.content
    if (typeof content === 'string') {
      const result = await rewriteContent(content, info, settings, media)
      if (!result.changed) continue
      message.content = result.parts.length === 1 && result.parts[0].type === 'text' ? result.parts[0].text : result.parts
      changed = true
      injected = message
    } else if (Array.isArray(content)) {
      const next = []
      let touched = false
      for (const part of content) {
        if (part?.type === 'text' && typeof part.text === 'string') {
          const result = await rewriteContent(part.text, info, settings, media)
          if (result.changed) {
            next.push(...result.parts)
            changed = true
            touched = true
            continue
          }
        }
        next.push(part)
      }
      message.content = next
      if (touched) injected = message
    }
  }
  if (!changed && media.length === 0) {
    return { changed: false, request, media, videoCapable: true }
  }
  appendNote(injected, coverageNote(media, settings))
  return { changed: true, request, media, videoCapable: true }
}

function mediaSummary(request) {
  const media = []
  for (const message of request?.messages ?? []) {
    if (!Array.isArray(message?.content)) continue
    for (const part of message.content) {
      if (part?.type === 'video_url') media.push({ partType: 'video_url', urlBytes: String(part.video_url?.url ?? '').length })
    }
  }
  return media
}

async function logEvent(settings, entry) {
  if (settings.logFile === null) return
  try {
    await fsp.mkdir(join(settings.logFile, '..'), { recursive: true })
    await fsp.appendFile(settings.logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
  } catch {
    /* logging must never break a request */
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limit) {
        reject(Object.assign(new Error('request body too large'), { code: 'BODY_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function forward(upstream, req, res, body) {
  const target = new URL(req.url ?? '/', upstream)
  const transport = target.protocol === 'https:' ? https : http
  const headers = {}
  for (const [key, value] of Object.entries(req.headers)) {
    if (!HOP_HEADERS.has(key) && value !== undefined) headers[key] = value
  }
  if (body !== undefined) headers['content-length'] = String(body.length)
  const upstreamRequest = transport.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      method: req.method,
      path: target.pathname + target.search,
      headers,
      timeout: 0,
    },
    (upstreamResponse) => {
      const outHeaders = {}
      for (const [key, value] of Object.entries(upstreamResponse.headers)) {
        if (!HOP_HEADERS.has(key)) outHeaders[key] = value
      }
      res.writeHead(upstreamResponse.statusCode ?? 502, outHeaders)
      upstreamResponse.pipe(res)
    },
  )
  upstreamRequest.on('error', (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('video-channel: upstream error: ' + error.message)
    } else {
      res.destroy(error)
    }
  })
  if (body !== undefined && body.length > 0) upstreamRequest.end(body)
  else upstreamRequest.end()
}

function isChatCompletions(req) {
  return req.method === 'POST' && /\/chat\/completions(?:\?|$)/.test(req.url ?? '')
}

async function handleRequest(req, res, settings, upstream) {
  let body
  try {
    body = await readBody(req, settings.maxBodyBytes)
  } catch (error) {
    if (error?.code === 'BODY_TOO_LARGE') {
      res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('video-channel: request body exceeds the configured limit')
      return
    }
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('video-channel: could not read request body')
    return
  }
  let outbound = body
  if (isChatCompletions(req) && body.length > 0) {
    try {
      const request = JSON.parse(body.toString('utf8'))
      const chatUrl = new URL(req.url ?? '/', upstream).href
      const videoCapable = await modelAcceptsVideo(fetch, chatUrl, req.headers, request.model, settings)
      const result = await rewriteRequestBody(request, settings, { videoCapable })
      if (result.changed) {
        outbound = Buffer.from(JSON.stringify(result.request))
        await logEvent(settings, {
          kind: 'request',
          model: request.model,
          videoCapable,
          media: result.media.map((item) => ({ name: item.name, bytes: item.bytes, durationSec: item.durationSec, path: item.path })),
        })
      } else if (videoCapable === false && shouldLog(`unsupported-model:${chatUrl}:${request.model}`)) {
        await logEvent(settings, {
          kind: 'skip-unsupported-model',
          url: chatUrl,
          model: request.model,
          note: 'endpoint does not declare video input; request left untouched',
        })
      }
    } catch {
      /* unparseable bodies are forwarded untouched */
    }
  }
  forward(upstream, req, res, outbound)
}

export function createProxy(settings) {
  const upstream = new URL(settings.upstream)
  const server = http.createServer((req, res) => {
    handleRequest(req, res, settings, upstream).catch((error) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('video-channel: ' + String(error?.message ?? error))
    })
  })
  return server
}

export function listen(server, settings) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(settings.listenPort, settings.listenHost, () => {
      server.off('error', reject)
      resolve(server.address())
    })
  })
}

/**
 * Cheap raw-text pre-filter: decides whether parsing a body is worth it.
 *
 * The raw body is JSON-escaped (`\"` and `\\`), so mention/handle syntax cannot
 * be matched reliably on it: a quoted `@"path"` arrives as `@\"path\"` (the
 * escape backslash defeats the quoted branch), and an unquoted capture is cut
 * at the first space — fatal for the space-containing filenames that DSH's
 * `@"..."` reference syntax exists for. This filter therefore only looks for
 * cheap signals (a handle phrase, or an `@` marker plus a configured video
 * extension somewhere in the text); rewriteRequestBody on the decoded text
 * makes the real decision and reports whether anything changed.
 */
function maybeVideoBody(body, settings) {
  if (body.includes('verbatim read-only copy saved at')) return true
  if (!body.includes('@')) return false
  const pattern = videoExtensionPattern(settings)
  return pattern !== null && pattern.test(body)
}

const extensionPatterns = new WeakMap()

function videoExtensionPattern(settings) {
  let pattern = extensionPatterns.get(settings.extensions)
  if (pattern === undefined) {
    const escaped = Object.keys(settings.extensions).map((ext) => ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    pattern = escaped.length === 0 ? null : new RegExp(`(?:${escaped.join('|')})`, 'i')
    extensionPatterns.set(settings.extensions, pattern)
  }
  return pattern
}

/** A file-attachment handle that names a video, whether or not the wording is the one we know. */
function looksLikeDroppedVideoHandle(body, settings) {
  if (!body.includes('[File "')) return false
  const pattern = videoExtensionPattern(settings)
  return pattern !== null && pattern.test(body)
}

/**
 * Rate-limited diagnostics. These never touch the request: they exist so a
 * silent no-op (endpoint without video, or DSH changing its attachment wording)
 * shows up in the log instead of becoming "video just doesn't work".
 */
const diagnosticCooldown = new Map()

function shouldLog(key, windowMs = 5 * 60 * 1000) {
  const now = Date.now()
  const last = diagnosticCooldown.get(key)
  if (last !== undefined && now - last < windowMs) return false
  diagnosticCooldown.set(key, now)
  if (diagnosticCooldown.size > 64) {
    for (const [entry, at] of diagnosticCooldown) if (now - at >= windowMs) diagnosticCooldown.delete(entry)
  }
  return true
}

/**
 * Whether the target model advertises native video input. Cached per endpoint
 * for 60s; unknown (probe failed / model absent) means "assume yes" so the
 * helper never degrades a working endpoint on a transient error.
 */
const capabilityCache = new Map()

function headerObject(headers) {
  if (headers === undefined || headers === null) return {}
  if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
    const out = {}
    headers.forEach((value, name) => {
      out[name] = value
    })
    return out
  }
  return { ...headers }
}

async function modelAcceptsVideo(fetchImpl, chatUrl, headers, model, settings) {
  if (settings.models.length > 0) return settings.models.includes(String(model))
  try {
    const modelsUrl = String(chatUrl).replace(/\/chat\/completions(?:\?.*)?$/, '/models')
    if (modelsUrl === chatUrl) return true
    const now = Date.now()
    let entry = capabilityCache.get(modelsUrl)
    if (entry === undefined || now - entry.at > 60000) {
      const wanted = {}
      for (const [name, value] of Object.entries(headerObject(headers))) {
        if (/^(authorization|x-api-key|anthropic-version)$/i.test(name) && typeof value === 'string') wanted[name] = value
      }
      const response = await fetchImpl(modelsUrl, { headers: { accept: 'application/json', ...wanted } })
      if (!response.ok) return true
      entry = { at: now, listing: await response.json() }
      capabilityCache.set(modelsUrl, entry)
    }
    const found = (entry.listing?.data ?? []).find((candidate) => String(candidate?.id) === String(model))
    if (found === undefined) return true
    const modalities = found.architecture?.input_modalities
    if (Array.isArray(modalities)) return modalities.includes('video')
    if (found.capabilities?.video === true) return true
    if (found.meta?.llamaswap?.video === true) return true
    return false
  } catch {
    return true
  }
}

/**
 * Zero-config mode: wrap globalThis.fetch inside the DSH host process. Only a
 * POST to an OpenAI chat-completions URL whose body names a local video file is
 * rewritten; every other request (and every response) passes through untouched.
 *
 * This is what makes "install the plugin, restart, attach a video" work with the
 * provider's existing baseURL — local, LAN or tunnel — because the bytes are read
 * from the machine that actually holds the file, and the request body is already
 * the thing pi-ai is about to send.
 *
 * @returns {() => void} disposer that restores the original fetch when called.
 */
export function installFetchInterceptor(settings) {
  const original = globalThis.fetch
  let restored = false
  const wrapped = async function (input, init) {
    let nextInit = init
    try {
      let url
      let method = init?.method
      if (typeof input === 'string') url = input
      else if (input instanceof URL) url = input.href
      else if (input !== null && typeof input === 'object' && 'url' in input) {
        url = input.url
        method = method ?? input.method
      }
      if (
        typeof url === 'string' &&
        String(method ?? 'GET').toUpperCase() === 'POST' &&
        /\/chat\/completions(?:\?|$)/.test(url) &&
        init !== undefined &&
        typeof init.body === 'string'
      ) {
        const namedVideo = maybeVideoBody(init.body, settings)
        if (!namedVideo && looksLikeDroppedVideoHandle(init.body, settings) && shouldLog(`gate-miss:${url}`)) {
          void logEvent(settings, {
            kind: 'gate-miss',
            url,
            note: 'a file handle names a video but nothing was rewritten; DSH attachment wording may have changed',
          })
        }
        let request
        if (namedVideo) {
          try {
            request = JSON.parse(init.body)
          } catch {
            request = undefined
          }
        }
        if (request !== undefined) {
          const videoCapable = await modelAcceptsVideo(original, url, init.headers, request.model, settings)
          const result = await rewriteRequestBody(request, settings, { videoCapable })
          if (result.changed) {
            nextInit = { ...init, body: JSON.stringify(result.request) }
            void logEvent(settings, {
              kind: 'fetch-rewrite',
              url,
              model: request.model,
              videoCapable,
              media: result.media.map((item) => ({ name: item.name, bytes: item.bytes, durationSec: item.durationSec, path: item.path })),
            })
          } else if (videoCapable === false && shouldLog(`unsupported-model:${url}:${request.model}`)) {
            void logEvent(settings, {
              kind: 'skip-unsupported-model',
              url,
              model: request.model,
              note: 'endpoint does not declare video input; request left untouched',
            })
          }
        }
      }
    } catch {
      nextInit = init
    }
    return original(input, nextInit)
  }
  globalThis.fetch = wrapped
  return () => {
    if (restored) return
    restored = true
    if (globalThis.fetch === wrapped) globalThis.fetch = original
  }
}

export async function apply(ctx) {
  const settings = await loadSettings()
  const disposers = []
  console.log(
    '[video-channel] v%s loaded (mode=%s, mentions=%s, resend=%s, maxFrames=%s, fps=%s, maxInlineBytes=%s)',
    VERSION,
    settings.mode,
    settings.mentions,
    settings.resend,
    settings.maxFrames,
    settings.fps === 0 ? 'auto' : settings.fps,
    settings.maxInlineBytes,
  )
  void logEvent(settings, {
    kind: 'startup',
    version: VERSION,
    mode: settings.mode,
    mentions: settings.mentions,
    resend: settings.resend,
    upstream: settings.upstream,
    listenPort: settings.listenPort,
    maxInlineBytes: settings.maxInlineBytes,
    maxFrames: settings.maxFrames,
    fps: settings.fps,
    models: settings.models,
  })
  if (settings.mode === 'fetch' || settings.mode === 'both') {
    disposers.push(installFetchInterceptor(settings))
    console.log('[video-channel] fetch interception on (zero-config: existing provider URLs keep working)')
  }
  if (settings.mode === 'proxy' || settings.mode === 'both') {
    const server = createProxy(settings)
    try {
      const address = await listen(server, settings)
      const port = typeof address === 'object' && address !== null ? address.port : settings.listenPort
      console.log('[video-channel] listening on http://%s:%s/v1 -> %s', settings.listenHost, port, settings.upstream)
      if (settings.models.length > 0) console.log('[video-channel] models:', settings.models.join(', '))
    } catch (error) {
      console.error('[video-channel] could not listen on', settings.listenHost, settings.listenPort, String(error?.message ?? error))
    }
    disposers.push(() => new Promise((resolve) => server.close(() => resolve())))
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* keep disposing */
      }
    }
  }
}



