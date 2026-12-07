import { createProxy, listen, loadSettings } from '../index.js'

const settings = await loadSettings()
const server = createProxy(settings)
const address = await listen(server, settings)
const port = typeof address === 'object' && address !== null ? address.port : settings.listenPort
console.log(`[video-channel] listening on http://${settings.listenHost}:${port}/v1 -> ${settings.upstream}`)
if (settings.models.length > 0) console.log('[video-channel] models:', settings.models.join(', '))

const shutdown = () => server.close(() => process.exit(0))
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
