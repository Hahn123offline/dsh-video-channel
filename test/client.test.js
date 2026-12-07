import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

/**
 * The client bundle is a plain browser script (lazy module-loader factory), so
 * a Node test cannot render it. It can still verify the two contracts that a
 * silent failure would otherwise only show up as "the chooser never appears":
 * the factory id equals the package name, and apply() registers the drop
 * chooser in the composer overlay slot.
 */
async function loadBundle() {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const loaded = []
  const React = {
    createElement: () => null,
    useMemo: (factory) => factory(),
    useState: (initial) => [initial, () => {}],
    useRef: (initial) => ({ current: initial }),
    useCallback: (callback) => callback,
    useEffect: () => undefined,
  }
  const ReactDOM = { createPortal: () => null }
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (options) => { loaded.push(options) } },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    document: { documentElement: { getAttribute: () => 'zh' } },
    navigator: { language: 'zh-CN' },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
    console,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  return { loaded, sandbox, React, ReactDOM }
}

test('the client bundle registers one factory whose id is the package name', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const { loaded } = await loadBundle()
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].id, pkg.name, 'module loader factory id must equal the package name')
  assert.equal(typeof loaded[0].factory, 'function')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(typeof pkg.dsh.client.immediately, 'boolean')
})

test('the client module registers the drop surface in the composer overlay slot', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const { loaded, React, ReactDOM } = await loadBundle()
  const module = loaded[0].factory((name) => {
    if (name === 'react') return React
    if (name === 'react-dom') return ReactDOM
    throw new Error(`unexpected require: ${name}`)
  })
  assert.equal(module.name, pkg.name)
  assert.ok(Array.isArray(module.inject) && module.inject.includes('slots'))
  const registrations = []
  const injections = []
  const ctx = {
    slots: {
      inject(key, install) {
        injections.push(key)
        install()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  module.apply(ctx)
  assert.deepEqual(injections, ['conversation.input.overlay'])
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].options.name, 'conversation.input.overlay')
  assert.equal(registrations[0].options.id, 'video-channel-drop')
  assert.equal(typeof registrations[0].component, 'function')
})
