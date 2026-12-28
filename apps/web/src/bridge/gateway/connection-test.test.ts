import { afterEach, expect, it, vi } from 'vitest'
import { GatewayAdapter } from './index'

const remoteUrl = 'https://mixed.example'

afterEach(() => {
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

it.each(['open', 'error'])(
  'tests mixed-gate tokens with an authenticated handshake: %s',
  async (event) => {
    const adapter = new GatewayAdapter()
    vi.spyOn(adapter, 'probeConnectionConfig').mockResolvedValue({
      authMode: 'oauth',
      acceptsSessionToken: true,
      baseUrl: remoteUrl,
      reachable: true,
      providers: [],
      version: '1.1.2',
      error: null,
    })
    const dial = vi.fn()
    const close = vi.fn()
    vi.stubGlobal(
      'WebSocket',
      class extends EventTarget {
        constructor(url: string) {
          super()
          dial(new URL(url).searchParams)
          queueMicrotask(() => this.dispatchEvent(new Event(event)))
        }

        close = close
      },
    )
    const result = await adapter.testConnectionConfig({
      mode: 'remote',
      remoteUrl,
      remoteAuthMode: 'token',
      remoteToken: 'a & b',
    })
    expect(result).toMatchObject({ reachable: true, ok: event === 'open' })
    expect(dial.mock.calls[0][0].get('target')).toBe(remoteUrl)
    expect(dial.mock.calls[0][0].get('token')).toBe('a & b')
    expect(close).toHaveBeenCalledOnce()
  },
)
