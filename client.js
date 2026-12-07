/**
 * dsh-video-channel client half: a drop chooser for video files.
 *
 * On this DSH version a dropped non-image file becomes an `@relative/path`
 * reference in the draft (the Desktop path bridge), so "drag a video in" and
 * "reference a video file" are the same gesture. This chooser makes the intent
 * explicit at drop time:
 *
 *   @提到  → insert the quoted path as text; the file stays a path reference
 *   传视频 → re-drop the file without its host path, so the composer uploads it
 *             as an attachment; the Host half then sends it as video_url
 *
 * Only video drops into the composer that owns this entry are intercepted;
 * every other drag and drop keeps the shipped behavior. The panel shows the
 * first frame of the dropped video, decoded by the browser from the File.
 *
 * The bundle is a lazy factory registered with the module loader; the id must
 * equal the package name. Object URLs and listeners are released on unmount or
 * when the choice is settled.
 */
window.__ModuleLoader__.load({
  id: 'dsh-video-channel',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const VIDEO_EXTENSION = /\.(mp4|m4v|mov|webm|mkv|avi|mpg|mpeg|ts|m2ts|flv|wmv|ogv|3gp)$/i
    // Set while the chooser re-dispatches its own drop: the capture listener
    // must not take that synthetic event back.
    let synthesizing = false
    const CARD_SELECTOR = '[data-composer-card]'

    const DICTS = {
      zh: {
        title: '这个视频怎么给模型？',
        dropHint: '其它类型的文件仍按原来的方式处理。',
        mention: '@提到',
        mentionHint: '只把路径放进输入框，模型按普通文件读，不发送视频',
        attach: '传视频',
        attachHint: '作为附件上传；支持视频输入的模型可以直接看',
        cancel: '取消',
        noPath: '浏览器里拿不到本地路径，只能「传视频」',
        notPlain: '当前正在发送，暂时不能添加',
        changed: '输入框刚变化过，请再试一次',
        failed: '没有找到上传入口，请用 + 按钮添加视频',
        count: '{count} 个视频',
        preview: '首帧预览',
      },
      en: {
        title: 'How should the model get this video?',
        dropHint: 'Other file types keep the shipped behavior.',
        mention: '@mention',
        mentionHint: 'Insert the path only; the model reads it as an ordinary file, no video',
        attach: 'Send video',
        attachHint: 'Upload as an attachment; video-capable models can watch it',
        cancel: 'Cancel',
        noPath: 'No local path in the browser; only “Send video” is available',
        notPlain: 'A message is being sent; adding is unavailable right now',
        changed: 'The draft just changed; please try again',
        failed: 'Upload entry not found; add the video with the + button',
        count: '{count} videos',
        preview: 'First frame',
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
      return (key, params) => {
        const template = dict[key] ?? key
        if (params === undefined) return template
        return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
      }
    }

    function isVideoFile(file) {
      if (file === null || typeof file !== 'object') return false
      if (typeof file.type === 'string' && file.type.startsWith('video/')) return true
      return VIDEO_EXTENSION.test(typeof file.name === 'string' ? file.name : '')
    }

    /** The Desktop bridge that turns a dropped File into its absolute path. */
    function hostPathOf(file) {
      try {
        const bridge = window.__DSH_HOST_PATHS__
        const path = bridge !== undefined && bridge !== null && typeof bridge.pathFor === 'function'
          ? bridge.pathFor(file)
          : ''
        return typeof path === 'string' ? path : ''
      } catch {
        return ''
      }
    }

    function mentionText(paths) {
      return paths.map((path) => `@"${path.replace(/"/g, '\\"')}"`).join(' ') + ' '
    }

    function releaseUrls(urls) {
      for (const url of urls) {
        try {
          URL.revokeObjectURL(url)
        } catch {
          /* already released */
        }
      }
    }

    function composerCardOf(node) {
      if (!(node instanceof Element)) return null
      return node.closest(CARD_SELECTOR)
    }

    const PANEL = {
      position: 'absolute',
      bottom: 'calc(100% + 8px)',
      left: 0,
      right: 0,
      margin: '0 auto',
      width: 'min(560px, 100%)',
      pointerEvents: 'auto',
      boxSizing: 'border-box',
      padding: '12px',
      borderRadius: 'var(--dsw-radius-panel, 16px)',
      border: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.35))',
      background: 'var(--dsw-specific-input-major, var(--dsw-alias-bg-elevated, #232323))',
      color: 'var(--dsw-alias-label-primary, inherit)',
      boxShadow: 'var(--dsw-elevation-soft, 0 10px 30px rgba(0, 0, 0, 0.35))',
      fontFamily: 'var(--dsw-font-family, inherit)',
      fontSize: 13,
      lineHeight: '20px',
    }

    function optionRow(t, { label, hint, disabled, onPick }) {
      return h(
        'button',
        {
          type: 'button',
          disabled,
          onClick: onPick,
          style: {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: 2,
            width: '100%',
            padding: '8px 10px',
            marginTop: 8,
            borderRadius: 'var(--dsw-radius-md, 10px)',
            border: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3))',
            background: 'transparent',
            color: 'inherit',
            textAlign: 'left',
            cursor: disabled ? 'not-allowed' : 'pointer',
            opacity: disabled ? 0.5 : 1,
          },
        },
        h('span', { style: { fontSize: 13, fontWeight: 600 } }, label),
        h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.8 } }, hint),
      )
    }

    function VideoDropChooser(props) {
      const t = React.useMemo(makeT, [])
      const inputActions = props.inputActions
      const sessionId = props.sessionId
      const phase = typeof props.useInput === 'function' ? props.useInput((state) => state.phase) : 'plain'
      const canEdit = phase === 'plain'
      const [pending, setPending] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const wrapperRef = React.useRef(null)
      const pendingRef = React.useRef(null)
      pendingRef.current = pending
      const canEditRef = React.useRef(canEdit)
      canEditRef.current = canEdit
      const tRef = React.useRef(t)
      tRef.current = t

      const clearPending = React.useCallback(() => {
        const current = pendingRef.current
        if (current !== null) releaseUrls(current.urls)
        pendingRef.current = null
        setPending(null)
        setNotice(null)
      }, [])

      // The drop listeners live for one mounted entry: the window capture layer
      // runs before the shipped document-level drop handler, and only a video
      // drop into THIS composer is taken over. Everything else passes through.
      React.useEffect(() => {
        const card = composerCardOf(wrapperRef.current)
        if (card === null) return undefined
        let depth = 0

        const transferOf = (event) => (synthesizing ? null : (event.dataTransfer ?? null))
        const hasFiles = (transfer) => transfer !== null && Array.from(transfer.types ?? []).includes('Files')
        // During dragenter/dragover the files are not readable yet; the items'
        // MIME types are the only signal, and an empty type may still be a
        // configured video extension name we cannot see until drop.
        const maybeVideoTransfer = (transfer) => {
          const items = Array.from(transfer.items ?? [])
          if (items.length === 0) return false
          return items.some((item) => item.kind === 'file' && (item.type.startsWith('video/') || item.type === ''))
        }
        const ours = (event) => composerCardOf(event.target) === card
        const take = (event) => {
          event.preventDefault()
          event.stopPropagation()
        }
        const videoDrag = (event) => {
          const transfer = transferOf(event)
          return transfer !== null && hasFiles(transfer) && maybeVideoTransfer(transfer) && ours(event)
        }

        const onDragEnter = (event) => {
          if (!videoDrag(event)) return
          take(event)
          depth += 1
        }
        const onDragOver = (event) => {
          if (!videoDrag(event)) return
          take(event)
          const transfer = event.dataTransfer
          if (transfer !== null && transfer !== undefined) transfer.dropEffect = 'copy'
        }
        const onDragLeave = (event) => {
          if (!videoDrag(event)) return
          take(event)
          depth = Math.max(0, depth - 1)
        }
        const onDrop = (event) => {
          if (synthesizing) return
          const transfer = event.dataTransfer
          if (transfer === null || transfer === undefined || !hasFiles(transfer) || !ours(event)) return
          const all = Array.from(transfer.files ?? [])
          const files = all.filter(isVideoFile)
          // A mixed batch keeps the shipped behavior for everything in it: the
          // chooser must never swallow the non-video files of the same drop.
          if (files.length === 0 || files.length !== all.length) return
          take(event)
          depth = 0
          const previous = pendingRef.current
          if (previous !== null) releaseUrls(previous.urls)
          const urls = []
          for (const file of files) {
            try {
              urls.push(URL.createObjectURL(file))
            } catch {
              urls.push('')
            }
          }
          setNotice(canEditRef.current ? null : tRef.current('notPlain'))
          const next = { files, urls }
          pendingRef.current = next
          setPending(next)
        }

        window.addEventListener('dragenter', onDragEnter, true)
        window.addEventListener('dragover', onDragOver, true)
        window.addEventListener('dragleave', onDragLeave, true)
        window.addEventListener('drop', onDrop, true)
        return () => {
          window.removeEventListener('dragenter', onDragEnter, true)
          window.removeEventListener('dragover', onDragOver, true)
          window.removeEventListener('dragleave', onDragLeave, true)
          window.removeEventListener('drop', onDrop, true)
          const current = pendingRef.current
          if (current !== null) {
            releaseUrls(current.urls)
            pendingRef.current = null
          }
        }
      }, [])

      // A session switch must not leave a chooser pointing at the previous one.
      React.useEffect(() => {
        clearPending()
      }, [sessionId, clearPending])

      React.useEffect(() => {
        if (pending === null) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            clearPending()
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [pending, clearPending])

      const chooseMention = () => {
        if (pending === null || inputActions === undefined) return
        const paths = pending.files.map(hostPathOf)
        if (paths.some((path) => path === '')) {
          setNotice(t('noPath'))
          return
        }
        try {
          const span = inputActions.captureInsertion()
          if (inputActions.insertText(mentionText(paths), span) !== true) {
            setNotice(t('changed'))
            return
          }
        } catch {
          setNotice(t('changed'))
          return
        }
        clearPending()
      }

      const chooseAttach = () => {
        if (pending === null) return
        const card = composerCardOf(wrapperRef.current)
        if (card === null) {
          setNotice(t('failed'))
          return
        }
        try {
          const lifted = pending.files.map((file) => new File([file], file.name, {
            type: file.type,
            lastModified: file.lastModified,
          }))
          const transfer = new DataTransfer()
          for (const file of lifted) transfer.items.add(file)
          // The shipped handler reads a host path from the File: a File built
          // here has none, so the composer uploads instead of making a mention.
          const event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer })
          synthesizing = true
          try {
            card.dispatchEvent(event)
          } finally {
            synthesizing = false
          }
        } catch {
          setNotice(t('failed'))
          return
        }
        clearPending()
      }

      if (pending === null) return h('div', { ref: wrapperRef, style: { display: 'none' } })

      const first = pending.files[0]
      const preview = pending.urls[0]
      const previewNode = preview !== undefined && preview !== ''
        ? h('video', {
          src: `${preview}#t=0.1`,
          muted: true,
          playsInline: true,
          preload: 'metadata',
          'aria-label': t('preview'),
          style: { width: 96, height: 54, objectFit: 'contain', borderRadius: 8, background: 'rgba(0, 0, 0, 0.35)', flex: 'none' },
        })
        : h('div', { style: { width: 96, height: 54, borderRadius: 8, background: 'rgba(127, 127, 127, 0.2)', flex: 'none' } })

      return h(
        'div',
        { ref: wrapperRef, style: { position: 'relative', height: 0 } },
        h(
          'div',
          { style: PANEL, 'data-video-channel-chooser': '' },
          h(
            'div',
            { style: { display: 'flex', gap: 10, alignItems: 'center' } },
            previewNode,
            h(
              'div',
              { style: { minWidth: 0 } },
              h('div', { style: { fontSize: 13, fontWeight: 600 } }, t('title')),
              h(
                'div',
                { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                pending.files.length > 1 ? `${first?.name ?? ''} · ${t('count', { count: pending.files.length })}` : (first?.name ?? ''),
              ),
            ),
          ),
          optionRow(t, {
            label: t('mention'),
            hint: t('mentionHint'),
            disabled: !canEdit || inputActions === undefined,
            onPick: chooseMention,
          }),
          optionRow(t, {
            label: t('attach'),
            hint: t('attachHint'),
            disabled: !canEdit,
            onPick: chooseAttach,
          }),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 8 } },
            h(
              'span',
              { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.8 } },
              notice ?? t('dropHint'),
            ),
            h(
              'button',
              {
                type: 'button',
                onClick: clearPending,
                style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 12, opacity: 0.75, flex: 'none' },
              },
              t('cancel'),
            ),
          ),
        ),
      )
    }

    return {
      name: 'dsh-video-channel',
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
          name: 'conversation.input.overlay',
          id: 'video-channel-drop',
          order: 40,
        }, VideoDropChooser))
      },
    }
  },
})
