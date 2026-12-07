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
    assert.equal(calls.length, 1)
    const sent = JSON.parse(calls[0].init.body)
    const parts = sent.messages[0].content
    assert.ok(Array.isArray(parts))
    const video = parts.find((part) => part.type === 'video_url')
    assert.ok(video, 'video_url part present')
    assert.equal(video.max_frames, 128)
    assert.ok(!calls[0].init.body.includes('verbatim read-only copy saved at'))
    restore()
    assert.equal(globalThis.fetch, calls[0] ? globalThis.fetch : globalThis.fetch)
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

test('an @path mention of a local video triggers rewriting too', async () => {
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
    const sent = JSON.parse(calls[0].init.body)
    const user = sent.messages.find((message) => message.role === 'user')
    assert.ok(Array.isArray(user.content))
    assert.ok(user.content.some((part) => part.type === 'video_url'))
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
