import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { VERSION, createProxy, listen, normalizeSettings, rewriteRequestBody } from '../index.js'

const SAMPLE = Buffer.from('not-a-real-mp4-but-bytes-are-bytes-0123456789')

async function fixture() {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'dvc-'))
  const file = join(dir, 'sample.mp4')
  await fsp.writeFile(file, SAMPLE)
  const sha = createHash('sha256').update(SAMPLE).digest('hex').slice(0, 8)
  return { dir, file, sha }
}

async function fakeUpstream() {
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seen.push({ method: req.method, url: req.url, body })
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'qwen4-35b-a3b-basalt', owned_by: 'llama-swap', architecture: { input_modalities: ['text', 'image', 'video'] } }] }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"model":"qwen","choices":[{"delta":{"content":"OK"}}]}\n\n')
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, seen, upstream: `http://127.0.0.1:${server.address().port}` }
}

async function startChannel(upstream, overrides = {}) {
  const settings = normalizeSettings({ upstream, listenPort: 0, ...overrides }, {})
  const server = createProxy(settings)
  const address = await listen(server, settings)
  return { settings, server, port: address.port }
}

function chatCall(seen) {
  const call = seen.find((entry) => entry.method === 'POST' && entry.url === '/v1/chat/completions')
  return call ?? seen[0]
}

function handleText(file, sha) {
  return `[File "sample.mp4" (${SAMPLE.length} bytes, sha256:${sha}): verbatim read-only copy saved at ${JSON.stringify(file)}.]`
}

test('file handle is rewritten into a video_url part and the response streams through', async () => {
  const { file, sha } = await fixture()
  const upstream = await fakeUpstream()
  const channel = await startChannel(upstream.upstream)
  try {
    const response = await fetch(`http://127.0.0.1:${channel.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
      body: JSON.stringify({
        model: 'qwen4-35b-a3b-basalt',
        stream: true,
        messages: [{ role: 'user', content: handleText(file, sha) }],
      }),
    })
    const text = await response.text()
    assert.match(text, /OK/)
    assert.match(text, /\[DONE\]/)
    const sent = JSON.parse(chatCall(upstream.seen).body)
    const parts = sent.messages[0].content
    assert.ok(Array.isArray(parts))
    const video = parts.find((part) => part.type === 'video_url')
    assert.ok(video, 'video_url part present')
    assert.ok(video.video_url.url.startsWith('data:video/mp4;base64,'))
    assert.equal(video.max_frames, undefined, 'no sampling hint unless configured')
    assert.equal(Buffer.from(video.video_url.url.split(',')[1], 'base64').toString('utf8'), SAMPLE.toString('utf8'))
    assert.ok(!JSON.stringify(sent).includes('verbatim read-only copy saved at'), 'handle text is gone')
    assert.ok(parts.some((part) => part.type === 'text' && /Native video is attached directly/.test(part.text)))
    assert.equal(chatCall(upstream.seen).method, 'POST')
  } finally {
    channel.server.close()
    upstream.server.close()
  }
})

test('@path mention resolves against the working directory when mentions=auto', async () => {
  const { dir } = await fixture()
  const upstream = await fakeUpstream()
  const channel = await startChannel(upstream.upstream, { mentions: 'auto' })
  try {
    await fetch(`http://127.0.0.1:${channel.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen4-35b-a3b-basalt',
        messages: [
          { role: 'system', content: `Current working directory: ${JSON.stringify(dir)}\nYou are an agent.` },
          { role: 'user', content: '看看 @sample.mp4 讲了什么' },
        ],
      }),
    })
    const sent = JSON.parse(chatCall(upstream.seen).body)
    const user = sent.messages.find((message) => message.role === 'user')
    const parts = user.content
    assert.ok(Array.isArray(parts))
    assert.ok(parts.some((part) => part.type === 'video_url'))
    assert.ok(!JSON.stringify(parts).includes('@sample.mp4'))
  } finally {
    channel.server.close()
    upstream.server.close()
  }
})

test('assistant messages and non-video mentions are untouched', async () => {
  const { file, sha } = await fixture()
  const upstream = await fakeUpstream()
  const channel = await startChannel(upstream.upstream)
  try {
    const assistantHandle = `[File "sample.mp4" (${SAMPLE.length} bytes, sha256:${sha}): verbatim read-only copy saved at ${JSON.stringify(file)}.]`
    await fetch(`http://127.0.0.1:${channel.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen4-35b-a3b-basalt',
        messages: [
          { role: 'user', content: 'hello, read @notes.txt please' },
          { role: 'assistant', content: assistantHandle },
        ],
      }),
    })
    const sent = JSON.parse(chatCall(upstream.seen).body)
    assert.equal(typeof sent.messages[0].content, 'string')
    assert.match(sent.messages[0].content, /@notes\.txt/)
    assert.match(sent.messages[1].content, /verbatim read-only copy saved at/)
  } finally {
    channel.server.close()
    upstream.server.close()
  }
})

test('a file over the inline limit becomes a text note, not a part', async () => {
  const { file, sha } = await fixture()
  const upstream = await fakeUpstream()
  const channel = await startChannel(upstream.upstream, { maxInlineBytes: 4 })
  try {
    await fetch(`http://127.0.0.1:${channel.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: handleText(file, sha) }] }),
    })
    const sent = JSON.parse(chatCall(upstream.seen).body)
    const text = typeof sent.messages[0].content === 'string' ? sent.messages[0].content : JSON.stringify(sent.messages[0].content)
    assert.match(text, /exceeds the/)
    assert.ok(!text.includes('"type":"video_url"'))
  } finally {
    channel.server.close()
    upstream.server.close()
  }
})

test('sha256 mismatch is refused', async () => {
  const { file } = await fixture()
  const upstream = await fakeUpstream()
  const channel = await startChannel(upstream.upstream)
  try {
    await fetch(`http://127.0.0.1:${channel.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: handleText(file, 'deadbeef') }] }),
    })
    const sent = JSON.parse(chatCall(upstream.seen).body)
    assert.match(JSON.stringify(sent), /sha256 mismatch/)
    assert.ok(!JSON.stringify(sent).includes('"type":"video_url"'))
  } finally {
    channel.server.close()
    upstream.server.close()
  }
})

test('the model allowlist disables rewriting for other models', async () => {
  const { file, sha } = await fixture()
  const upstream = await fakeUpstream()
  const channel = await startChannel(upstream.upstream, { models: ['only-this-one'] })
  try {
    await fetch(`http://127.0.0.1:${channel.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'other', messages: [{ role: 'user', content: handleText(file, sha) }] }),
    })
    const sent = JSON.parse(chatCall(upstream.seen).body)
    assert.equal(typeof sent.messages[0].content, 'string')
    assert.match(sent.messages[0].content, /verbatim read-only copy saved at/)
  } finally {
    channel.server.close()
    upstream.server.close()
  }
})

test('GET /v1/models is proxied untouched', async () => {
  const upstream = await fakeUpstream()
  const channel = await startChannel(upstream.upstream)
  try {
    const response = await fetch(`http://127.0.0.1:${channel.port}/v1/models`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.data[0].id, 'qwen4-35b-a3b-basalt')
  } finally {
    channel.server.close()
    upstream.server.close()
  }
})

test('rewriteRequestBody is a no-op when nothing matches', async () => {
  const request = { model: 'm', messages: [{ role: 'user', content: 'plain question' }] }
  const result = await rewriteRequestBody(request, normalizeSettings({}, {}))
  assert.equal(result.changed, false)
  assert.equal(result.request.messages[0].content, 'plain question')
})

test('an @mention that cannot be attached leaves a note in place of the mention', async () => {
  // The file-handle branch already left a visible note for dropped files; the
  // @mention branch used to skip silently, so a dropped video was invisible.
  const dir = await fsp.mkdtemp(join(tmpdir(), 'dvc-'))
  const missing = join(dir, 'clip.mp4') // the directory exists, the file does not
  const request = {
    model: 'm',
    messages: [{ role: 'user', content: `看看 @${missing} 是什么` }],
  }
  const result = await rewriteRequestBody(request, normalizeSettings({ mentions: 'auto' }, {}))
  assert.equal(result.changed, true)
  const text = JSON.stringify(request.messages[0].content)
  assert.match(text, /file not found/)
  assert.ok(!text.includes('"type":"video_url"'))
})

test('a video @mention is left as a path reference by default', async () => {
  const { file } = await fixture()
  const request = {
    model: 'm',
    messages: [{ role: 'user', content: `这个文件 @${file} 怎么用 ffmpeg 处理？` }],
  }
  const result = await rewriteRequestBody(request, normalizeSettings({}, {}))
  assert.equal(result.changed, false)
  assert.equal(typeof request.messages[0].content, 'string')
  assert.match(request.messages[0].content, /@/)
})

test('an endpoint without video gets no rewrite and no injected note', async () => {
  const { file, sha } = await fixture()
  const handle = handleText(file, sha)
  const request = { model: 'm', messages: [{ role: 'user', content: handle }] }
  const result = await rewriteRequestBody(request, normalizeSettings({}, {}), { videoCapable: false })
  assert.equal(result.changed, false)
  assert.equal(request.messages[0].content, handle, 'handle text is preserved verbatim')
  assert.equal(JSON.stringify(request).includes('"type":"video_url"'), false)
  assert.equal(JSON.stringify(request).includes('Video input note'), false)
})

test('defaults are those of a serialiser, not a sampler', () => {
  const defaults = normalizeSettings({}, {})
  assert.equal(defaults.mentions, 'off')
  assert.equal(defaults.maxFrames, 0)
  assert.equal(defaults.fps, 0)
  assert.equal(defaults.resend, 'once', 'a video is sent once per turn, not on every model step')
  assert.equal(normalizeSettings({ maxFrames: 256 }, {}).maxFrames, 256)
})

test('the running build reports its own version', async () => {
  // Startup prints this version and writes a `startup` log entry: "is that
  // machine running the new code?" is otherwise only inferable from behaviour.
  assert.match(VERSION, /^\d+\.\d+\.\d+/)
  const pkg = JSON.parse(await fsp.readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(VERSION, pkg.version)
})


function countVideoParts(request) {
  let count = 0
  for (const message of request?.messages ?? []) {
    if (!Array.isArray(message?.content)) continue
    for (const part of message.content) if (part?.type === 'video_url') count += 1
  }
  return count
}

test('the video is injected only in the step that answers the new user message', async () => {
  // A stateless provider gets the whole history on every model step. Re-injecting
  // the media on every step made the endpoint decode the same 10 MB video at each
  // step of an agent turn (observed as exploding first-token latency and a context
  // full of video every step). The step that answers the user's new message is the
  // one whose video-bearing message has no assistant/tool reply behind it yet.
  const { file, sha } = await fixture()
  const settings = normalizeSettings({}, {})
  const openingTurn = [
    { role: 'user', content: `看看这个视频讲了什么 ${handleText(file, sha)}` },
    { role: 'user', content: 'Current working directory: "C:\\\\work".' },
    { role: 'user', content: 'Time sampled while preparing turn 1, step 1: 2026-12-11T23:26:17+08:00.' },
  ]
  const laterStep = [
    ...openingTurn,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'video_storyboard', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'storyboard ready' }] },
    { role: 'user', content: 'Time sampled while preparing turn 1, step 2: 2026-12-11T23:27:00+08:00.' },
  ]

  const first = await rewriteRequestBody({ model: 'm', messages: structuredClone(openingTurn) }, settings)
  assert.equal(first.changed, true)
  assert.equal(countVideoParts(first.request), 1, 'the step that opens the turn carries the video')
  assert.match(JSON.stringify(first.request), /Video input note/)

  const later = await rewriteRequestBody({ model: 'm', messages: structuredClone(laterStep) }, settings)
  assert.equal(later.changed, false, 'later steps of the same turn are left untouched')
  assert.equal(countVideoParts(later.request), 0, 'no video bytes on later steps')
  assert.match(JSON.stringify(later.request), /verbatim read-only copy saved at/, 'the handle (path) stays')
})

test('resend: every-step keeps the old behaviour for endpoints that need the media each step', async () => {
  const { file, sha } = await fixture()
  const settings = normalizeSettings({ resend: 'every-step' }, {})
  const laterStep = [
    { role: 'user', content: handleText(file, sha) },
    { role: 'assistant', content: 'answered' },
    { role: 'tool', toolCallId: 'c', content: [{ type: 'text', text: 'r' }] },
    { role: 'user', content: 'Time sampled while preparing turn 1, step 2: x.' },
  ]
  const result = await rewriteRequestBody({ model: 'm', messages: structuredClone(laterStep) }, settings)
  assert.equal(result.changed, true)
  assert.equal(countVideoParts(result.request), 1)
})

test('a video sent in a later turn is injected again', async () => {
  const { file, sha } = await fixture()
  const request = {
    model: 'm',
    messages: [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'tool output' }] },
      { role: 'user', content: [{ type: 'text', text: '看另一个 ' }, { type: 'text', text: handleText(file, sha) }] },
      { role: 'user', content: 'Time sampled while preparing turn 2, step 1: x.' },
    ],
  }
  const result = await rewriteRequestBody(request, normalizeSettings({}, {}))
  assert.equal(result.changed, true)
  assert.equal(countVideoParts(result.request), 1)
})

test('rewriting an already-injected body adds no second video', async () => {
  const { file, sha } = await fixture()
  const settings = normalizeSettings({}, {})
  const request = { model: 'm', messages: [{ role: 'user', content: handleText(file, sha) }] }
  const once = await rewriteRequestBody(request, settings)
  assert.equal(countVideoParts(once.request), 1)
  const twice = await rewriteRequestBody(once.request, settings)
  assert.equal(countVideoParts(twice.request), 1)
  assert.equal(twice.changed, false)
})

