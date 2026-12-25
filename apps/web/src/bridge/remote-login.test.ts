import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildWebBridge } from './adapter'
import { getPrimaryConnection, upsertConnection } from './registry'

beforeEach(() => window.localStorage.clear())
afterEach(() => {
  vi.unstubAllGlobals()
})

it('reports the saved primary the Web bridge will dial, or null for an empty registry', async () => {
  const bridge = buildWebBridge()
  const first = getPrimaryConnection()
  upsertConnection({ ...first, id: 'other', url: 'https://other.example' })
  await bridge.connections!.setPrimary('other')
  await expect(bridge.getConnectionTarget!('research')).resolves.toBe('other')
  await bridge.connections!.remove('other')
  await expect(bridge.getConnectionTarget!()).resolves.toBe(first.id)
  await bridge.connections!.remove(first.id)
  await expect(bridge.getConnectionTarget!()).resolves.toBeNull()
})

it('keeps sign-out available if the proxy cannot clear either cookie', async () => {
  const bridge = buildWebBridge()
  const first = getPrimaryConnection()
  upsertConnection({ ...first, authMode: 'oauth', token: '' })
  const ended = vi.fn()
  bridge.onRemoteLogout!(ended)
  await bridge.getGatewayWsUrl()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.endsWith('/session/logout')
        ? new Response(null, { status: 503 })
        : Response.json({ ok: true }),
    ),
  )
  await expect(
    bridge.oauthLogoutConnectionConfig(getPrimaryConnection().url),
  ).resolves.toMatchObject({ ok: false, connected: true })
  expect(ended).toHaveBeenCalledTimes(1)
  await expect(bridge.getGatewayWsUrl()).resolves.toMatchObject({
    needsOauthLogin: true,
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ ok: true })),
  )
  await expect(bridge.oauthLogoutConnectionConfig(first.url)).resolves.toMatchObject({
    connected: false,
  })
  await bridge.oauthPasteConnectionConfig!(first.url, 'callback')
  await expect(bridge.getGatewayWsUrl()).resolves.toMatchObject({ ok: true })
})

it('rotates chat ids on account changes and blocks a sign-in during cookie cleanup', async () => {
  const bridge = buildWebBridge()
  const first = getPrimaryConnection()
  upsertConnection({ ...first, authMode: 'oauth', token: '' })
  const ended = vi.fn()
  bridge.onRemoteLogout!(ended)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ ok: true })),
  )
  const before = await bridge.getGatewayWsUrl()
  await bridge.passwordLoginConnectionConfig!(first.url, 'password', 'other', 'example')
  expect(await bridge.getGatewayWsUrl()).not.toEqual(before)
  expect(ended).toHaveBeenCalledTimes(1)
  const logout = bridge.oauthLogoutConnectionConfig(first.url)
  await expect(
    bridge.oauthPasteConnectionConfig!(first.url, 'callback'),
  ).rejects.toThrow(/sign-out/i)
  await logout
  expect(ended).toHaveBeenCalledTimes(2)
})

it('ends only the matching cookie-backed chat dials, until a new sign-in', async () => {
  const bridge = buildWebBridge()
  const first = getPrimaryConnection()
  const dial = async (connectionId?: string) => {
    const result = connectionId
      ? await bridge.getGatewayWsUrlFor!({ connectionId })
      : await bridge.getGatewayWsUrl()
    if (typeof result === 'string' || !result.ok) throw new Error('expected a dial')
    return new URL(result.wsUrl).searchParams.get('desktop_login')
  }
  expect(await dial()).toBeNull()
  const oauth = { ...first, authMode: 'oauth' as const, token: '' }
  upsertConnection(oauth)
  upsertConnection({ ...oauth, id: 'other', url: 'https://other.example' })
  const id = await dial()
  const other = await dial('other')
  expect(id).toBeTruthy()
  expect(await dial(first.id)).toBe(id)
  expect(other).not.toBe(id)
  const ended = vi.fn()
  const stop = bridge.onRemoteLogout!(ended)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ ok: true, remoteConfirmed: false })),
  )
  const logout = bridge.oauthLogoutConnectionConfig(`${first.url}/`)
  expect(ended).toHaveBeenCalledWith(id)
  await expect(logout).resolves.toMatchObject({
    connected: false,
    remoteConfirmed: false,
  })
  await expect(bridge.getGatewayWsUrl()).resolves.toMatchObject({
    ok: false,
    needsOauthLogin: true,
  })
  expect(await dial('other')).toBe(other)
  await bridge.passwordLoginConnectionConfig!(first.url, 'password', 'user', 'example')
  expect(await dial()).not.toBe(id)
  stop()
  await bridge.oauthLogoutConnectionConfig(first.url)
  expect(ended).toHaveBeenCalledTimes(1)
})
