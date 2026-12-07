/**
 * dsh-video-channel client half: a two-way drop surface for video files.
 *
 * On this DSH version a dropped non-image file becomes an `@relative/path`
 * reference in the draft (the Desktop path bridge), so "drag a video in" and
 * "reference a video file" are the same gesture. While a video is dragged over
 * the page this plugin replaces the shipped drop hint with a split surface:
 *
 *   top half    → the drop passes through to the composer: an @path reference
 *   bottom half → the file is re-dropped without its host path, so the
 *                 composer uploads it and the Host half sends it as video_url
 *
 * The shape of the drop (position) picks the intent, so no follow-up click is
 * needed. Only a drop whose files are ALL video files is taken over; every
 * other drop, and every non-video drag, keeps the shipped behavior.
 *
 * The overlay is a singleton: one module-level controller owns the window
 * listeners and the drop decision, and only the first mounted slot entry
 * renders the surface (portal to document.body). Object URLs and listeners are
 * released on unmount.
 */
window.__ModuleLoader__.load({
  id: 'dsh-video-channel',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement

    const VIDEO_EXTENSION = /\.(mp4|m4v|mov|webm|mkv|avi|mpg|mpeg|ts|m2ts|flv|wmv|ogv|3gp)$/i
    const CARD_SELECTOR = '[data-composer-card]'

    const DICTS = {
      zh: {
        topLabel: '引用',
        topHint: '拖到上半部分：只把路径放进输入框，模型按普通文件读',
        bottomLabel: '直发',
        bottomHint: '拖到下半部分：作为附件上传，支持视频的模型可以直接看',
        release: '松开即执行 · Esc 取消',
      },
      en: {
        topLabel: 'Reference',
        topHint: 'Drop in the top half: inserts the path; the model reads it as an ordinary file',
        bottomLabel: 'Send video',
        bottomHint: 'Drop in the bottom half: uploads as an attachment; video-capable models can watch it',
        release: 'Release to apply · Esc cancels',
      },
    }

    function currentLang() {
      try {
        const lang = document.documentElement.getAttribute('lang') || navigator.language || 'zh'
        return String(lang).toLowerCase().startsWith('zh') ? 'zh' : 'en'
      } catch {
        return 'zh'
      }
    }

    function makeT() {
      const dict = DICTS[currentLang()] ?? DICTS.zh
      return (key) => dict[key] ?? key
    }

    function isVideoFile(file) {
      if (file === null || typeof file !== 'object') return false
      if (typeof file.type === 'string' && file.type.startsWith('video/')) return true
      return VIDEO_EXTENSION.test(typeof file.name === 'string' ? file.name : '')
    }

    /** A File rebuilt from the dropped one carries no host path, so the composer uploads it. */
    function dispatchUpload(card, files) {
      const lifted = files.map((file) => new File([file], file.name, {
        type: file.type,
        lastModified: file.lastModified,
      }))
      const transfer = new DataTransfer()
      for (const file of lifted) transfer.items.add(file)
      const event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer })
      card.dispatchEvent(event)
    }

    /** Card of the composer under the pointer, or the first mounted composer. */
    function cardAt(clientX, clientY) {
      let closest = null
      try {
        const element = typeof document.elementFromPoint === 'function'
          ? document.elementFromPoint(clientX, clientY)
          : null
        if (element instanceof Element) closest = element.closest(CARD_SELECTOR)
      } catch {
        closest = null
      }
      return closest ?? document.querySelector(CARD_SELECTOR)
    }

    /**
     * One singleton for the whole page: window listeners, the split state, and
     * the drop decision. Slot entries subscribe to be told when to render; only
     * the elected (first) subscriber renders, so N mounted composers still show
     * one surface and take one decision.
     */
    function createDropController() {
      const subscribers = new Map()
      let nextId = 0
      let snapshot = { visible: false, half: 'bottom', leader: undefined }
      let installed = false
      let depth = 0
      let synthesizing = false
      let hideTimer = null

      const emit = () => {
        for (const listener of subscribers.values()) {
          try {
            listener()
          } catch {
            /* a broken subscriber must not break the drop */
          }
        }
      }
      const publish = (patch) => {
        const next = { ...snapshot, ...patch }
        if (next.visible === snapshot.visible && next.half === snapshot.half && next.leader === snapshot.leader) return
        snapshot = next
        emit()
      }
      const keepAlive = () => {
        if (hideTimer === null) return
        clearTimeout(hideTimer)
        hideTimer = null
      }
      const scheduleHide = () => {
        keepAlive()
        hideTimer = setTimeout(() => {
          hideTimer = null
          depth = 0
          publish({ visible: false })
        }, 250)
      }
      const halfAt = (clientY) => (clientY < window.innerHeight / 2 ? 'top' : 'bottom')
      const transferOf = (event) => event.dataTransfer ?? null
      const isFileDrag = (transfer) => transfer !== null && Array.from(transfer.types ?? []).includes('Files')
      // During dragenter/dragover the files are not readable yet: the items'
      // MIME types are the only signal, and an empty type may still be a
      // configured video by extension name.
      const mayBeVideo = (transfer) => {
        const items = Array.from(transfer?.items ?? [])
        return items.some((item) => item.kind === 'file' && (item.type === '' || item.type.startsWith('video/')))
      }
      const reset = () => {
        keepAlive()
        depth = 0
        publish({ visible: false })
      }
      const onDragEnter = (event) => {
        const transfer = transferOf(event)
        if (!isFileDrag(transfer) || !mayBeVideo(transfer)) return
        keepAlive()
        depth += 1
        event.preventDefault()
        event.stopPropagation()
        publish({ visible: true, half: halfAt(event.clientY) })
      }
      const onDragOver = (event) => {
        const transfer = transferOf(event)
        if (!isFileDrag(transfer) || !mayBeVideo(transfer)) return
        keepAlive()
        event.preventDefault()
        event.stopPropagation()
        if (transfer !== null) transfer.dropEffect = 'copy'
        publish({ visible: true, half: halfAt(event.clientY) })
      }
      const onDragLeave = (event) => {
        if (!snapshot.visible) return
        if (!isFileDrag(transferOf(event))) return
        depth = Math.max(0, depth - 1)
        const leftViewport = event.clientX <= 0 || event.clientY <= 0
          || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight
        // A drag that leaves the window never reports dragend here; hide after
        // a beat unless another dragover keeps the surface alive.
        if (leftViewport || depth === 0 || event.target === document.documentElement || event.target === document.body) {
          scheduleHide()
        }
      }
      const onDragEnd = () => reset()
      const onKeyDown = (event) => {
        if (snapshot.visible && event.key === 'Escape') reset()
      }
      const onDrop = (event) => {
        if (synthesizing) return
        const transfer = transferOf(event)
        if (!isFileDrag(transfer)) return
        const files = Array.from(transfer.files ?? [])
        const videos = files.filter(isVideoFile)
        // Mixed or non-video batches keep the shipped behavior untouched.
        if (videos.length === 0 || videos.length !== files.length) {
          reset()
          return
        }
        const half = halfAt(event.clientY)
        const card = cardAt(event.clientX, event.clientY)
        reset()
        // Top half (reference) is the shipped drop: let it reach the composer.
        if (half === 'top' || card === null) return
        event.preventDefault()
        event.stopPropagation()
        synthesizing = true
        try {
          dispatchUpload(card, videos)
        } catch {
          /* the shipped handler simply never sees this drop */
        } finally {
          synthesizing = false
        }
      }

      const install = () => {
        if (installed) return
        installed = true
        window.addEventListener('dragenter', onDragEnter, true)
        window.addEventListener('dragover', onDragOver, true)
        window.addEventListener('dragleave', onDragLeave, true)
        window.addEventListener('drop', onDrop, true)
        window.addEventListener('dragend', onDragEnd, true)
        window.addEventListener('keydown', onKeyDown, true)
      }
      const uninstall = () => {
        if (!installed) return
        installed = false
        window.removeEventListener('dragenter', onDragEnter, true)
        window.removeEventListener('dragover', onDragOver, true)
        window.removeEventListener('dragleave', onDragLeave, true)
        window.removeEventListener('drop', onDrop, true)
        window.removeEventListener('dragend', onDragEnd, true)
        window.removeEventListener('keydown', onKeyDown, true)
        reset()
      }

      return {
        nextId: () => ++nextId,
        getSnapshot: () => snapshot,
        subscribe(id, listener) {
          subscribers.set(id, listener)
          if (snapshot.leader === undefined) publish({ leader: id })
          install()
          return () => {
            subscribers.delete(id)
            if (snapshot.leader === id) {
              const next = subscribers.keys().next().value
              publish({ leader: next })
            }
            if (subscribers.size === 0) uninstall()
          }
        },
      }
    }

    const controller = createDropController()

    const MASK = {
      position: 'fixed',
      inset: 0,
      zIndex: 1000,
      display: 'flex',
      flexDirection: 'column',
      pointerEvents: 'none',
      fontFamily: 'var(--dsw-font-family, inherit)',
      background: 'var(--dsw-alias-bg-mask-drop, rgba(0, 0, 0, 0.45))',
      backdropFilter: 'blur(6px)',
      WebkitBackdropFilter: 'blur(6px)',
    }

    function halfStyle(active) {
      return {
        flex: '1 1 50%',
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        margin: 12,
        borderRadius: 'var(--dsw-radius-panel, 16px)',
        border: active
          ? '2px solid var(--dsw-alias-state-business-primary, #3964FE)'
          : '2px dashed var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.5))',
        background: active
          ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #3964FE) 16%, transparent)'
          : 'transparent',
        color: active
          ? 'var(--dsw-alias-label-primary, inherit)'
          : 'var(--dsw-alias-label-secondary, inherit)',
        opacity: active ? 1 : 0.75,
        transition: 'background-color 120ms ease, opacity 120ms ease',
        textAlign: 'center',
        padding: '0 24px',
      }
    }

    const LABEL = { fontSize: 20, fontWeight: 600, lineHeight: '28px' }
    const HINT = { fontSize: 13, lineHeight: '20px', maxWidth: 520, opacity: 0.85 }

    function DropSurface({ half, t }) {
      return createPortal(
        h(
          'div',
          { style: MASK, 'data-video-channel-surface': '' },
          h(
            'div',
            { style: halfStyle(half === 'top') },
            h('div', { style: LABEL }, t('topLabel')),
            h('div', { style: HINT }, t('topHint')),
          ),
          h(
            'div',
            { style: halfStyle(half === 'bottom') },
            h('div', { style: LABEL }, t('bottomLabel')),
            h('div', { style: HINT }, t('bottomHint')),
          ),
          h(
            'div',
            {
              style: {
                position: 'absolute',
                left: 0,
                right: 0,
                bottom: 12,
                textAlign: 'center',
                fontSize: 12,
                color: 'var(--dsw-alias-label-tertiary, inherit)',
                opacity: 0.8,
              },
            },
            t('release'),
          ),
        ),
        document.body,
      )
    }

    function VideoDropSurface() {
      const idRef = React.useRef(0)
      if (idRef.current === 0) idRef.current = controller.nextId()
      const [state, setState] = React.useState(() => controller.getSnapshot())
      React.useEffect(() => controller.subscribe(idRef.current, () => {
        setState(controller.getSnapshot())
      }), [])
      if (!state.visible || state.leader !== idRef.current) return null
      return h(DropSurface, { half: state.half, t: makeT() })
    }

    return {
      name: 'dsh-video-channel',
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
          name: 'conversation.input.overlay',
          id: 'video-channel-drop',
          order: 40,
        }, VideoDropSurface))
      },
    }
  },
})
