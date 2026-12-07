import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { probeDurationSeconds } from '../index.js'

function mvhdBuffer(timescale, duration) {
  const type = Buffer.from('mvhd')
  const body = Buffer.alloc(4 + 4 + 4 + 4 + 4 + 100) // version/flags, times, scale, dur, padding
  body[0] = 0
  body.writeUInt32BE(timescale, 12)
  body.writeUInt32BE(duration, 16)
  const box = Buffer.alloc(4 + 4 + body.length)
  box.writeUInt32BE(box.length, 0)
  type.copy(box, 4)
  body.copy(box, 8)
  return box
}

test('reads the mvhd timescale and duration from an MP4', async () => {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'dvc-dur-'))
  const file = join(dir, 'clip.mp4')
  await fsp.writeFile(file, mvhdBuffer(1000, 32800))
  assert.equal(await probeDurationSeconds(file), 32.8)
})

test('unknown or non-MP4 files report no duration', async () => {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'dvc-dur-'))
  const webm = join(dir, 'clip.webm')
  await fsp.writeFile(webm, Buffer.from('not a box layout'))
  assert.equal(await probeDurationSeconds(webm), undefined)
  assert.equal(await probeDurationSeconds(join(dir, 'missing.mp4')), undefined)
})
