import { afterEach, expect, it, vi } from 'vitest'
import { desktopClientIdentity, desktopClientIdentitySync } from '@/lib/client-identity'
import { buildWebBridge, installWebBridge } from './adapter'

afterEach(() => {
  vi.restoreAllMocks()
  window.localStorage.clear()
  delete (window as { hermesDesktop?: unknown }).hermesDesktop
})

it('identifies as Web in the initial hello and after version discovery', async () => {
  installWebBridge()
  expect(desktopClientIdentitySync()).toMatchObject({
    kind: 'webapp',
    name: 'hermes-webapp',
  })
  const identity = await desktopClientIdentity()
  expect(desktopClientIdentitySync()).toEqual(identity)
})

it('shares a relay-only owner across bridges until site data is cleared', async () => {
  const read = () => buildWebBridge().relayOwnerId!()
  const [first, second] = await Promise.all([read(), read()])
  expect(first).toMatch(/^[0-9a-f]{32}$/)
  expect(second).toBe(first)
  window.localStorage.clear()
  expect(await read()).not.toBe(first)
})

it('repairs an invalid owner and returns no owner if storage is blocked', async () => {
  const bridge = buildWebBridge()
  window.localStorage.setItem('hermes-web.relay-owner.v1', 'not-an-id')
  expect(await bridge.relayOwnerId!()).toMatch(/^[0-9a-f]{32}$/)
  window.localStorage.clear()
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Blocked', 'SecurityError')
  })
  expect(await bridge.relayOwnerId!()).toBe('')
})
