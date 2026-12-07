import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { installFetchInterceptor, normalizeSettings } from '../index.js'

const SAMPLE = Buffer.from('fetch-mode-fake-mp4-bytes')

async function fixture() {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'dvc-fetch-'))
  const file = join(dir, 'clip.mp4')
  await fsp.writeFile(file, SAMPLE)
  const sha = createHash('sha256').update(SAMPLE).digest('hex').slice(0, 8)
  return { file, sha }
}

function handleText(file, sha) {
  return `[File "clip.mp4" (${SAMPLE.length} bytes, sha256:${sha}): verbatim read-only copy saved at ${JSON.stringify(file)}.]`
}

function captureFetch() {
  const calls = []
  globalThis.fetch = async (input, init) => {
    calls.push({ input, init })
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return calls
}

test('zero-config mode rewrites a chat-completions body naming a local video', async () => {
  const { file, sha } = await fixture()
  const realFetch = globalThis.fetch
  try {
    const calls = captureFetch()
    const restore = installFetchInterceptor(normalizeSettings({ maxFrames: 128 }, {}))
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: handleText(file, sha) }] })
    const response = await globalThis.fetch('https://gateway.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    assert.equal(response.status, 200)
    const chatCall = calls.find((call) => call.init?.body !== undefined)
    assert.ok(chatCall, 'chat request reached the transport')
    const sent = JSON.parse(chatCall.init.body)
    const parts = sent.messages[0].content
    assert.ok(Array.isArray(parts))
    const video = parts.find((part) => part.type === 'video_url')
    assert.ok(video, 'video_url part present')
    assert.equal(video.max_frames, 128)
    assert.ok(!chatCall.init.body.includes('verbatim read-only copy saved at'))
    restore()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('non-chat URLs and bodies without a video handle pass through untouched', async () => {
  const realFetch = globalThis.fetch
  try {
    const calls = captureFetch()
    const restore = installFetchInterceptor(normalizeSettings({}, {}))
    const plain = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hello' }] })
    await globalThis.fetch('https://gateway.test/v1/chat/completions', { method: 'POST', body: plain })
    await globalThis.fetch('https://gateway.test/v1/models')
    assert.equal(calls[0].init.body, plain)
    assert.equal(calls[1].input, 'https://gateway.test/v1/models')
    restore()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a non-video file handle is left alone', async () => {
  const realFetch = globalThis.fetch
  try {
    const calls = captureFetch()
    const restore = installFetchInterceptor(normalizeSettings({}, {}))
    const body = `[File "notes.txt" (10 bytes, sha256:deadbeef): verbatim read-only copy saved at "C:\\\\tmp\\\\notes.txt".]`
    await globalThis.fetch('https://gateway.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: body }] }),
    })
    assert.equal(calls[0].init.body.includes('video_url'), false)
    restore()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('an @path mention is a path reference and stays untouched by default', async () => {
  const { file } = await fixture()
  const realFetch = globalThis.fetch
  try {
    const calls = captureFetch()
    const restore = installFetchInterceptor(normalizeSettings({}, {}))
    const body = JSON.stringify({
      model: 'm',
      messages: [
        { role: 'system', content: `Current working directory: ${JSON.stringify(file.replace(/[^\\/]+$/, ''))}` },
        { role: 'user', content: `看看 @clip.mp4 是什么颜色` },
      ],
    })
    await globalThis.fetch('https://gateway.test/v1/chat/completions', { method: 'POST', body })
    assert.equal(calls[0].init.body, body, 'request left byte-identical')
    restore()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('mentions=auto turns an @path mention of a local video into video input', async () => {
  const { file } = await fixture()
  const realFetch = globalThis.fetch
  try {
    const calls = captureFetch()
    const restore = installFetchInterceptor(normalizeSettings({ mentions: 'auto' }, {}))
    const body = JSON.stringify({
      model: 'm',
      messages: [
        { role: 'system', content: `Current working directory: ${JSON.stringify(file.replace(/[^\\/]+$/, ''))}` },
        { role: 'user', content: `看看 @clip.mp4 是什么颜色` },
      ],
    })
    await globalThis.fetch('https://gateway.test/v1/chat/completions', { method: 'POST', body })
    const sent = JSON.parse(calls[0].init.body)
    const user = sent.messages.find((message) => message.role === 'user')
    assert.ok(Array.isArray(user.content))
    assert.ok(user.content.some((part) => part.type === 'video_url'))
    restore()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a quoted @mention with spaces in the path is rewritten when mentions=auto', async () => {
  // DSH's reference syntax quotes paths that contain spaces. On the wire the
  // body is JSON-escaped, which used to defeat the raw-body pre-filter for
  // exactly this shape: `@\"path\"` missed the quoted branch, and the unquoted
  // capture was cut at the first space of the filename.
  const dir = await fsp.mkdtemp(join(tmpdir(), 'dvc quoted dir-'))
  const file = join(dir, 'my clip.mp4')
  await fsp.writeFile(file, SAMPLE)
  const realFetch = globalThis.fetch
  try {
    const calls = captureFetch()
    const restore = installFetchInterceptor(normalizeSettings({ mentions: 'auto' }, {}))
    await globalThis.fetch('https://quoted-mention.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: `@"${file}" 这个视频是什么颜色` }] }),
    })
    const chatCall = calls.find((call) => call.init?.body !== undefined)
    assert.ok(chatCall, 'chat request reached the transport')
    const parts = JSON.parse(chatCall.init.body).messages[0].content
    assert.ok(Array.isArray(parts))
    const video = parts.find((part) => part.type === 'video_url')
    assert.ok(video, 'video_url part present for a quoted, spaced path')
    assert.equal(Buffer.from(video.video_url.url.split(',')[1], 'base64').toString('utf8'), SAMPLE.toString('utf8'))
    restore()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('an @mention over the inline limit leaves a visible note instead of passing silently', async () => {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'dvc note dir-'))
  const file = join(dir, 'clip.mp4')
  await fsp.writeFile(file, SAMPLE)
  const realFetch = globalThis.fetch
  try {
    const calls = captureFetch()
    const restore = installFetchInterceptor(normalizeSettings({ maxInlineBytes: 4, mentions: 'auto' }, {}))
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: `@"${file}" 看看这个` }] })
    await globalThis.fetch('https://oversize-mention.test/v1/chat/completions', { method: 'POST', body })
    const chatCall = calls.find((call) => call.init?.body !== undefined)
    assert.ok(chatCall, 'chat request reached the transport')
    assert.notEqual(chatCall.init.body, body, 'the body was rewritten, not passed through untouched')
    const text = JSON.stringify(JSON.parse(chatCall.init.body).messages[0].content)
    assert.match(text, /exceeds the/)
    assert.ok(!text.includes('"type":"video_url"'))
    restore()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the rewritten request carries a factual provenance note about sampling', async () => {
  const { file, sha } = await fixture()
  const realFetch = globalThis.fetch
  try {
    const calls = captureFetch()
    const restore = installFetchInterceptor(normalizeSettings({ maxFrames: 128 }, {}))
    await globalThis.fetch('https://gateway.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: handleText(file, sha) }] }),
    })
    const parts = JSON.parse(calls[0].init.body).messages[0].content
    const note = parts.find((part) => part.type === 'text' && part.text.includes('You see sampled frames'))
    assert.ok(note, 'coverage note present')
    assert.match(note.text, /at most 128 frames/)
    assert.match(note.text, /source path/)
    assert.equal(/video_storyboard|video_zoom|ASR/.test(note.text), false, 'no tool or service names')
    restore()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('with no sampling configured the note says the endpoint decides', async () => {
  const { file, sha } = await fixture()
  const realFetch = globalThis.fetch
  try {
    const calls = captureFetch()
    const restore = installFetchInterceptor(normalizeSettings({}, {}))
    await globalThis.fetch('https://gateway.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: handleText(file, sha) }] }),
    })
    const parts = JSON.parse(calls[0].init.body).messages[0].content
    const note = parts.find((part) => part.type === 'text' && part.text.includes('Video input note'))
    assert.ok(note, 'coverage note present')
    assert.match(note.text, /endpoint-default sampling/)
    assert.equal(parts.some((part) => part.type === 'video_url' && part.max_frames !== undefined), false)
    restore()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a model whose listing lacks video is left completely untouched', async () => {
  const { file, sha } = await fixture()
  const realFetch = globalThis.fetch
  try {
    const calls = []
    globalThis.fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'm', architecture: { input_modalities: ['text'] } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      calls.push({ input, init })
      return new Response('ok')
    }
    const restore = installFetchInterceptor(normalizeSettings({}, {}))
    const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: handleText(file, sha) }] })
    await globalThis.fetch('https://no-video.test/v1/chat/completions', { method: 'POST', body })
    assert.equal(calls[0].init.body, body, 'no rewrite, no injected note, no tool names')
    restore()
  } finally {
    globalThis.fetch = realFetch
  }
})

test('restoring the interceptor puts the previous fetch back', async () => {
  const realFetch = globalThis.fetch
  try {
    const calls = captureFetch()
    const previous = globalThis.fetch
    const restore = installFetchInterceptor(normalizeSettings({}, {}))
    assert.notEqual(globalThis.fetch, previous)
    restore()
    assert.equal(globalThis.fetch, previous)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('mode defaults to both and accepts fetch/proxy', () => {
  assert.equal(normalizeSettings({}, {}).mode, 'both')
  assert.equal(normalizeSettings({ mode: 'fetch' }, {}).mode, 'fetch')
  assert.equal(normalizeSettings({ mode: 'proxy' }, {}).mode, 'proxy')
  assert.equal(normalizeSettings({ mode: 'bogus' }, {}).mode, 'both')
})
