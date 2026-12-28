import { beforeEach, describe, expect, it, vi } from 'vitest'
import { desktopClientIdentity } from '@/lib/client-identity'
import { hostHas } from '@/lib/host-capabilities'

import { buildWebBridge, installWebBridge } from './adapter'
import { MemoryBlobStore } from './blob-store'
import { getPrimaryConnection, loadRegistry, upsertConnection } from './registry'

type Bridge = Window['hermesDesktop']

describe('buildWebBridge / installWebBridge', () => {
  beforeEach(() => {
    window.localStorage.clear()
    delete (window as { hermesDesktop?: unknown }).hermesDesktop
  })

  it('installWebBridge mounts the full typed surface', () => {
    const bridge = installWebBridge()

    expect(window.hermesDesktop).toBe(bridge)
    expect(typeof bridge.getConnection).toBe('function')
    expect(typeof bridge.api).toBe('function')
    expect(typeof bridge.getBootProgress).toBe('function')
    expect(typeof bridge.petOverlay!.open).toBe('function')
    expect(typeof bridge.git!.review.list).toBe('function')
    expect(typeof bridge.terminal.start).toBe('function')
    expect(typeof bridge.saveGatewayFile).toBe('function')
    // 上游 2026-09-12 新增必填 savePastedText：桥面必须给出实现（不是 undefined）。
    expect(typeof bridge.savePastedText).toBe('function')
  })

  it('bridge satisfies the global type contract (compile-time check)', () => {
    const bridge = buildWebBridge()
    const typed: Bridge = bridge
    expect(typed).toBeDefined()
  })

  it('reports Web client identity without opting into the serving-origin host', async () => {
    const bridge = installWebBridge()
    const { appVersion } = await bridge.getVersion()

    expect(document.documentElement.dataset.hermesDesktopHost).toBeUndefined()
    expect(hostHas('gatewayManagement')).toBe(true)
    expect(hostHas('servingOriginConnection')).toBe(false)
    expect(hostHas('browserNotifications')).toBe(true)
    expect(hostHas('serverBackedPreviewWatch')).toBe(true)
    await expect(desktopClientIdentity()).resolves.toEqual({
      kind: 'webapp',
      name: 'hermes-webapp',
      version: appVersion,
    })
  })

  it('watches a preview on its owning gateway, profile and session', async () => {
    const primary = getPrimaryConnection()
    upsertConnection({
      ...primary,
      id: 'preview-remote',
      url: 'https://preview.example',
    })
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ path: '/work/draft.md', stamp: '1' }))
      .mockResolvedValueOnce(Response.json({ path: '/work/draft.md', stamp: '2' }))
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    vi.useFakeTimers()
    const bridge = buildWebBridge()
    const changed = vi.fn()
    const unsubscribe = bridge.onPreviewFileChanged!(changed)

    try {
      const watch = await bridge.watchPreviewFile!('file:///work/draft.md', {
        connectionId: 'preview-remote',
        profile: 'work',
        sessionId: 'session-1',
      })
      expect(watch).toHaveProperty('id')
      if (!('id' in watch)) throw new Error('watch was not registered')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(changed).toHaveBeenCalledWith({
        id: watch.id,
        path: '/work/draft.md',
        url: 'file:///work/draft.md',
      })
      expect(fetchMock).toHaveBeenCalledWith(
        `${window.location.origin}/api/fs/stat?path=%2Fwork%2Fdraft.md&session_id=session-1&profile=work`,
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-Hermes-Target': 'https://preview.example',
          }),
        }),
      )
      await expect(bridge.stopPreviewFileWatch!(watch.id)).resolves.toBe(true)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      unsubscribe()
      vi.useRealTimers()
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })

  it('checks granted notification support without requesting permission', async () => {
    const bridge = buildWebBridge()
    const requestPermission = vi.fn()
    const notification = { permission: 'default', requestPermission }
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('Notification', notification)

    try {
      await expect(bridge.notifySupported!()).resolves.toBe(false)
      notification.permission = 'granted'
      await expect(bridge.notifySupported!()).resolves.toBe(true)
      vi.stubGlobal('isSecureContext', false)
      await expect(bridge.notifySupported!()).resolves.toBe(false)
      expect(requestPermission).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('getConnection returns the seeded mock connection', async () => {
    loadRegistry()
    const bridge = buildWebBridge()
    const conn = await bridge.getConnection()

    expect(conn.baseUrl).toBe(window.location.origin)
    expect(conn.token).toBe('mock-token')
  })

  it('denied members return safe empty shapes instead of undefined', async () => {
    const bridge = buildWebBridge()

    expect(await bridge.petOverlay!.open({} as never)).toEqual({ ok: false })
    expect(await bridge.quickEntry!.getSettings()).toMatchObject({ enabled: false })
    expect(await bridge.quickEntry!.listWindows()).toEqual({
      ok: false,
      reason: 'unavailable',
    })
    expect(await bridge.quickEntry!.captureWindow('window')).toEqual({
      ok: false,
      reason: 'unavailable',
    })
    expect(await bridge.updates.check()).toMatchObject({ supported: false })
    expect(await bridge.requestMicrophoneAccess()).toBe(false)
    // directories 对浏览器本地文件无意义 → 不开文件框、直接返回空。
    expect(await bridge.selectPaths({ directories: true })).toEqual([])
  })

  it('selectPaths opens a native file picker and returns picked files as web-blob paths', async () => {
    // jsdom 没有原生对话框：拦截 <input> 构造，捕获后手动派发 change 模拟选中。
    const createElement = document.createElement.bind(document)
    let captured: HTMLInputElement | null = null
    // Electron's DOM augmentation (pulled in by the vendored global.d.ts) adds a
    // `createElement('webview')` overload, so vi.spyOn resolves the spy to that
    // single signature. Re-type it to a plain mock so the implementation keeps
    // the generic DOM signature this test needs.
    const spy = vi.spyOn(document, 'createElement') as unknown as {
      mockImplementation: (
        impl: (tagName: string, options?: ElementCreationOptions) => HTMLElement,
      ) => unknown
      mockRestore: () => void
    }
    spy.mockImplementation((tagName: string, options?: ElementCreationOptions) => {
      const el = createElement(tagName, options)

      if (tagName === 'input') {
        captured = el as HTMLInputElement
      }

      return el
    })

    try {
      const bridge = buildWebBridge()
      const pending = bridge.selectPaths({ multiple: false })
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(captured).not.toBeNull()
      expect(captured!.type).toBe('file')
      expect(captured!.multiple).toBe(false)

      const file = new File(['hello'], 'note.txt')
      Object.defineProperty(captured!, 'files', { value: [file], configurable: true })
      captured!.dispatchEvent(new Event('change'))

      await expect(pending).resolves.toEqual([
        expect.stringMatching(/^web-blob:\/\/attach\/[a-f0-9]{32}\/note\.txt$/),
      ])
    } finally {
      spy.mockRestore()
    }
  })

  it('denied terminal.start rejects with a clear message (callers show an error state)', async () => {
    const bridge = buildWebBridge()

    await expect(bridge.terminal.start()).rejects.toThrow(
      /not available in the browser/,
    )
  })

  it('denied mcpOauth rejects listen/wait so the renderer falls back to the legacy gateway listener flow', async () => {
    const bridge = buildWebBridge()

    await expect(bridge.mcpOauth!.listen()).rejects.toThrow(
      /not available in the browser/,
    )
    await expect(bridge.mcpOauth!.wait('x')).rejects.toThrow(
      /not available in the browser/,
    )
    await expect(bridge.mcpOauth!.cancel('x')).resolves.toBe(false)
  })

  it('subscription members return unsubscribe functions', () => {
    const bridge = buildWebBridge()

    expect(typeof bridge.onBootProgress(() => undefined)).toBe('function')
    expect(typeof bridge.onBackendExit(() => undefined)).toBe('function')
    expect(typeof bridge.petOverlay!.onState(() => undefined)).toBe('function')
    expect(bridge.hud?.nativeDrag).toBe(false)
    expect(bridge.hud?.windowing).toEqual({
      clientPlacement: false,
      controlDrag: false,
      nativeDrag: false,
      solid: false,
      workspaceTransfer: false,
    })
    expect(typeof bridge.hud?.beginMove).toBe('function')
    expect(typeof bridge.hud?.endMove).toBe('function')
    expect(typeof bridge.hud?.setWorkspaceTransfer).toBe('function')
    expect(typeof bridge.hud?.resetLayout).toBe('function')
    expect(typeof bridge.hud?.onGameOverlay(() => undefined)).toBe('function')
    expect(typeof bridge.quickEntry!.onSubmit(() => undefined)).toBe('function')
  })

  it('browser-native members work without throwing', async () => {
    const bridge = buildWebBridge()

    expect(typeof bridge.openExternal).toBe('function')
    expect(await bridge.fetchLinkTitle('http://127.0.0.1:1/nope')).toBe('')
    expect(bridge.getPathForFile({} as File)).toBe('')
    // 无 Battery API 的测试环境：恒 AC。
    expect(await bridge.getOnBattery!()).toBe(false)
    expect(typeof bridge.onBatteryChanged!(() => undefined)).toBe('function')
  })

  it('exposes the A/C group surfaces added by ADR-0027', async () => {
    const bridge = buildWebBridge()

    // A 组：类 2 走代理，类 1 浏览器等价。
    expect(typeof bridge.getConnectionFor).toBe('function')
    expect(typeof bridge.getGatewayWsUrlFor).toBe('function')
    expect(typeof bridge.getAgentRoster).toBe('function')
    expect(typeof bridge.recycleBackend).toBe('function')
    expect(typeof bridge.probeLocalBackend).toBe('function')
    expect(typeof bridge.probePluginRepo).toBe('function')
    expect(typeof bridge.getMachineProfile).toBe('function')

    const profile = await bridge.getMachineProfile!()
    expect(profile.locale).toBe(navigator.language)
    expect(profile.platform).toBe('web')

    expect(await bridge.probeLocalBackend!()).toEqual({ bootstrapNeeded: false })
    expect((await bridge.probePluginRepo!({ identifier: 'owner/repo' })).agent).toBe(
      true,
    )

    // C 组：浏览器等价面 + 注册表字段写入。
    expect(await bridge.getEmbedHostOrigin!()).toBe(window.location.origin)
    expect(bridge.localSkin).toBeNull()
    expect(typeof bridge.contextMenuCopyImage).toBe('function')
    expect(typeof bridge.logLine).toBe('function')
    expect(typeof bridge.readFileDataUrlForAttach).toBe('function')
    expect(typeof bridge.onExternalOpenFailed!(() => undefined)).toBe('function')
    expect(typeof bridge.onNotificationActivate!(() => undefined)).toBe('function')
    expect(typeof bridge.connections!.setLaunchMode).toBe('function')
    expect(typeof bridge.connections!.setLastUsed).toBe('function')

    const registry = await bridge.connections!.setLaunchMode!('last-used')
    expect(registry.registry.launchMode).toBe('last-used')
  })

  describe('web multi-window = same-origin new tabs (web port of desktop openWindow / openSessionWindow)', () => {
    it('canOpenSessionWindow / canOpenNewWindow report true (bridge exposes the fns)', async () => {
      const bridge = buildWebBridge()
      // canOpen* 判定只看桥是否暴露对应函数；web 桥暴露了浏览器实现。
      expect(typeof bridge.openSessionWindow).toBe('function')
      expect(typeof bridge.openWindow).toBe('function')
      expect(typeof bridge.openBrowserWindow).toBe('function')
      expect(typeof bridge.onBrowserPopoutClosed).toBe('function')
      expect(await bridge.getSecretStorageEncryption!()).toEqual({ on: false })
      expect(await bridge.setSecretStorageEncryption!(true)).toEqual({ on: false })
      expect(typeof bridge.profile.remember).toBe('function')
    })

    it('openSessionWindow opens ?win=secondary#/<id> in a new tab', async () => {
      const openMock = vi.fn(
        (_url?: string | URL, _target?: string, _features?: string) => ({
          closed: false,
        }),
      )
      vi.stubGlobal('open', openMock)
      const bridge = buildWebBridge()

      const result = await bridge.openSessionWindow('s1')

      expect(result).toEqual({ ok: true })
      expect(openMock).toHaveBeenCalledTimes(1)
      expect(openMock.mock.calls[0][0]).toBe(
        `${window.location.origin}/?win=secondary#/s1`,
      )
      // target 必须是 _blank（新 tab），保留桌面「副本窗口」的并行语义。
      expect(openMock.mock.calls[0][1]).toBe('_blank')
      vi.unstubAllGlobals()
    })

    it('openSessionWindow passes watch=1 for spectator windows', async () => {
      const openMock = vi.fn(
        (_url?: string | URL, _target?: string, _features?: string) => ({
          closed: false,
        }),
      )
      vi.stubGlobal('open', openMock)
      const bridge = buildWebBridge()

      await bridge.openSessionWindow('s1', { watch: true })

      expect(openMock.mock.calls[0][0]).toBe(
        `${window.location.origin}/?win=secondary&watch=1#/s1`,
      )
      vi.unstubAllGlobals()
    })

    it('openSessionWindow encodes the session id in the hash route', async () => {
      const openMock = vi.fn(
        (_url?: string | URL, _target?: string, _features?: string) => ({
          closed: false,
        }),
      )
      vi.stubGlobal('open', openMock)
      const bridge = buildWebBridge()

      await bridge.openSessionWindow('a b/c')

      expect(openMock.mock.calls[0][0]).toBe(
        `${window.location.origin}/?win=secondary#/a%20b%2Fc`,
      )
      vi.unstubAllGlobals()
    })

    it('openSessionWindow returns ok:false when the popup is blocked (window.open null)', async () => {
      vi.stubGlobal(
        'open',
        vi.fn(() => null),
      )
      const bridge = buildWebBridge()

      const result = await bridge.openSessionWindow('s1')

      expect(result).toEqual({
        ok: false,
        error: expect.stringContaining('blocked'),
      })
      vi.unstubAllGlobals()
    })

    it('openWindow opens a fresh peer tab at the app base URL', async () => {
      const openMock = vi.fn(
        (_url?: string | URL, _target?: string, _features?: string) => ({
          closed: false,
        }),
      )
      vi.stubGlobal('open', openMock)
      const bridge = buildWebBridge()

      const result = await bridge.openWindow()

      expect(result).toEqual({ ok: true })
      expect(openMock.mock.calls[0][0]).toBe(`${window.location.origin}/`)
      expect(openMock.mock.calls[0][1]).toBe('_blank')
      vi.unstubAllGlobals()
    })

    it('openBrowserWindow opens ?win=browser&tab=<id> in a new tab', async () => {
      vi.useFakeTimers()
      const posted: unknown[] = []
      const channels: {
        close: ReturnType<typeof vi.fn>
        postMessage: ReturnType<typeof vi.fn>
      }[] = []
      class MockBroadcastChannel {
        close = vi.fn()
        postMessage = vi.fn((payload: unknown) => posted.push(payload))

        constructor(_name: string) {
          channels.push(this)
        }

        addEventListener(): void {
          // no-op
        }

        removeEventListener(): void {
          // no-op
        }
      }
      const openMock = vi.fn(
        (_url?: string | URL, _target?: string, _features?: string) => ({
          closed: false,
        }),
      )
      vi.stubGlobal('open', openMock)
      vi.stubGlobal('BroadcastChannel', MockBroadcastChannel)
      const bridge = buildWebBridge()

      const result = await bridge.openBrowserWindow!('tab 1')

      expect(result).toEqual({ ok: true })
      expect(openMock.mock.calls[0][0]).toBe(
        `${window.location.origin}/?win=browser&tab=tab%201#/`,
      )
      expect(openMock.mock.calls[0][1]).toBe('_blank')
      expect(posted).toEqual([])
      openMock.mock.results[0].value.closed = true
      vi.advanceTimersByTime(1000)
      expect(posted).toEqual([{ kind: 'closed', tabId: 'tab 1' }])
      expect(channels[0].close).toHaveBeenCalledTimes(1)
      vi.unstubAllGlobals()
      vi.useRealTimers()
    })

    it('openBrowserWindow returns ok:false for an empty tab id', async () => {
      const bridge = buildWebBridge()

      await expect(bridge.openBrowserWindow!('  ')).resolves.toEqual({
        ok: false,
        error: 'invalid-tab-id',
      })
    })
  })
})

describe('browser virtual blob files (ADR-0020: saveImageBuffer/saveClipboardImage)', () => {
  // jsdom 无 OPFS：blob 存储注入内存 fake（ADR-0020 存储层抽象）。
  const makeBridge = () => buildWebBridge({}, new MemoryBlobStore())

  it('saveImageBuffer returns a virtual path whose bytes read back as a data URL (no gateway fetch)', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const bridge = makeBridge()

    const path = await bridge.saveImageBuffer(new Uint8Array([1, 2, 3]), '.png')
    expect(path).toMatch(/^web-blob:\/\/attach\//)

    const dataUrl = await bridge.readFileDataUrl(path)
    expect(dataUrl).toBe('data:image/png;base64,AQID')
    // 虚拟路径命中内存缓存，不发任何 gateway 请求。
    expect(fetchMock).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('readFileDataUrl falls through to gateway REST for non-virtual paths', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ dataUrl: 'data:image/png;base64,AAAA' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const bridge = makeBridge()

    const dataUrl = await bridge.readFileDataUrl('/repo/a.png')
    expect(dataUrl).toBe('data:image/png;base64,AAAA')
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${window.location.origin}/api/fs/read-data-url?path=%2Frepo%2Fa.png`,
    )
    vi.unstubAllGlobals()
  })

  it('uploads a selected File as multipart to the session owner, not the primary', async () => {
    upsertConnection({
      ...getPrimaryConnection(),
      id: 'upload-owner',
      url: 'https://upload.example/prefix/',
      authMode: 'token',
      token: 'upload-token',
    })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ detail: 'Upload needs one file part' }, { status: 400 }),
      )
      .mockResolvedValueOnce(
        Response.json({ path: '/staged/a.wav', mime_type: 'audio/wav' }),
      )
    const append = vi.spyOn(FormData.prototype, 'append')
    vi.stubGlobal('fetch', fetchMock)
    try {
      const bridge = makeBridge()
      const file = new File(['original bytes'], 'a.wav', { type: 'audio/wav' })
      const filePath = await bridge.saveImageFile!(file, file.name)
      await expect(
        bridge.uploadLocalFile!({
          connectionId: 'upload-owner',
          profile: 'agent+review',
          filePath,
          filename: file.name,
          path: '/api/chat/media-upload',
        }),
      ).resolves.toEqual({ path: '/staged/a.wav', mime_type: 'audio/wav' })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      for (const [url, init] of fetchMock.mock.calls) {
        expect(url).toBe(
          `${window.location.origin}/api/chat/media-upload?profile=agent%2Breview`,
        )
        expect(init).toMatchObject({
          credentials: 'include',
          method: 'POST',
          redirect: 'error',
          headers: {
            'X-Hermes-Target': 'https://upload.example/prefix',
            'X-Hermes-Session-Token': 'upload-token',
          },
        })
        expect(init?.headers).not.toHaveProperty('Content-Type')
      }
      expect((fetchMock.mock.calls[0][1]?.body as FormData).has('file')).toBe(false)
      const uploaded = (fetchMock.mock.calls[1][1]?.body as FormData).get('file')
      expect(uploaded).toMatchObject({
        name: 'a.wav',
        type: 'audio/wav',
        size: file.size,
      })
      expect(append.mock.calls[0][1]).toBe(file)
    } finally {
      append.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it.each([
    '/etc/notes.png',
    'file:///repo/a.png',
    'https://other.example/a.png',
    'web-blob://attach/999/a.png',
  ])(
    'never resolves an unregistered upload source as a gateway read: %s',
    async (filePath) => {
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)
      try {
        const bridge = makeBridge()
        await expect(
          bridge.uploadLocalFile!({
            filePath,
            filename: 'a.png',
            path: '/api/chat/image-upload',
          }),
        ).rejects.toThrow(/browser attachment/i)
        expect(fetchMock).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )

  it('does not turn stale virtual paths into gateway reads in the legacy reader', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const bridge = makeBridge()
      await expect(
        bridge.readFileDataUrlForAttach!('web-blob://attach/stale/a.png'),
      ).resolves.toBe('')
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps the inline data_url fallback on its specified gateway and profile', async () => {
    upsertConnection({
      ...getPrimaryConnection(),
      id: 'inline-owner',
      url: 'https://inline.example',
      authMode: 'oauth',
      token: '',
    })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ path: '/staged/a.png' }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const bridge = makeBridge()
      const body = { data_url: 'data:image/png;base64,AQID', filename: 'a.png' }
      const request = {
        connectionId: 'inline-owner',
        profile: 'review',
        method: 'POST',
        path: '/api/chat/image-upload',
        body,
      }
      await expect(bridge.api(request)).resolves.toEqual({ path: '/staged/a.png' })
      await expect(
        bridge.api({ ...request, connectionId: 'deleted-owner' }),
      ).rejects.toThrow('No connection with id')
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        `${window.location.origin}/api/chat/image-upload?profile=review`,
        expect.objectContaining({
          credentials: 'include',
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            'X-Hermes-Target': 'https://inline.example',
          },
          body: JSON.stringify(body),
        }),
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('saveImageBuffer accepts ArrayBuffer input', async () => {
    const bridge = makeBridge()

    const path = await bridge.saveImageBuffer(new Uint8Array([255]).buffer, '.jpg')
    expect(path).toMatch(/^web-blob:\/\/attach\//)
    expect(await bridge.readFileDataUrl(path)).toBe('data:image/jpeg;base64,/w==')
  })

  it('saveClipboardImage returns empty when the clipboard API is unavailable', async () => {
    const bridge = makeBridge()

    expect(await bridge.saveClipboardImage()).toBe('')
  })

  it('saveClipboardImage reads an image from navigator.clipboard into a virtual path', async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
    const item = {
      types: ['text/plain', 'image/png'],
      getType: vi.fn(async (type: string) =>
        type === 'image/png' ? blob : new Blob(),
      ),
    }
    ;(navigator as { clipboard?: unknown }).clipboard = {
      read: vi.fn(async () => [item]),
    }
    const bridge = makeBridge()

    const path = await bridge.saveClipboardImage()
    expect(path).toMatch(/^web-blob:\/\/attach\//)
    expect(await bridge.readFileDataUrl(path)).toBe('data:image/png;base64,AQID')
    delete (navigator as { clipboard?: unknown }).clipboard
  })
})
