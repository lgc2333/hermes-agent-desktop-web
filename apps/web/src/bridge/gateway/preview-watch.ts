import type { HermesApiRequest } from '@/global'
import { createBrowserPreviewWatchBridge } from '@/lib/browser-preview-watch'
import { BrowserApiError } from '@/lib/browser-transport'

import {
  getPrimaryConnection,
  hasConnection,
  readProfilePreference,
  unknownConnectionIdError,
} from '../registry'
import { fetchGatewayResponse } from './rest'

export function createWebPreviewWatch() {
  return createBrowserPreviewWatchBridge({
    currentConnectionId: () => getPrimaryConnection().id,
    currentProfile: readProfilePreference,
    async api<T>({
      path,
      profile,
      connectionId,
      timeoutMs,
    }: HermesApiRequest): Promise<T> {
      if (connectionId?.trim() && !hasConnection(connectionId)) {
        throw new BrowserApiError(409, unknownConnectionIdError(connectionId).message)
      }
      const route = new URL(path, window.location.origin)
      if (profile) route.searchParams.set('profile', profile)
      const res = await fetchGatewayResponse(
        route.pathname + route.search,
        connectionId,
        {
          signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
        },
      )
      if (!res.ok) {
        throw new BrowserApiError(res.status, await res.text(), res.statusText)
      }
      if (/^text\/html\b/i.test(res.headers.get('Content-Type') ?? '')) {
        throw new BrowserApiError(404, '{"detail":"Not Found"}')
      }
      return (await res.json()) as T
    },
  }).bridge
}
