import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

import { usePluginProbe } from '@/app/settings/use-plugin-probe'

import { probePluginRepoInBrowser } from './bridge/gateway/plugin-probe'

afterEach(() => vi.unstubAllGlobals())

it('keeps the catalog pin verified by the gateway without enabling desktop plugin installation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('hermesDesktop', {
    probePluginRepo: async (payload: { identifier: string }) =>
      probePluginRepoInBrowser(payload),
  })
  const sha = 'a'.repeat(40)
  const capabilities = { hash: 'gateway-disclosure', declared: [], descriptions: {} }
  const gatewayProbe = vi.fn(async () => ({
    ok: true,
    agent: true,
    desktop: true,
    catalogPin: true,
    sha,
    capabilities,
  }))
  let probe!: ReturnType<typeof usePluginProbe>
  function Harness() {
    probe = usePluginProbe('unavailable', gatewayProbe)
    return null
  }
  const root = createRoot(document.createElement('div'))
  try {
    await act(async () => root.render(createElement(Harness)))
    await act(async () => {
      probe.start('owner/repo')
      await probe.settled()
    })
    expect(gatewayProbe).toHaveBeenCalledWith('owner/repo')
    expect(probe.probe).toMatchObject({
      catalogPin: true,
      sha,
      capabilities,
      desktop: false,
    })
  } finally {
    await act(async () => root.unmount())
  }
})
