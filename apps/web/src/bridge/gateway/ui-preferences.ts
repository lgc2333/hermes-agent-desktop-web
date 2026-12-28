/**
 * UI 偏好共享存储（上游 2026-11-03 新增可选桥面 `uiPreferences`）。
 *
 * 桌面端 preload 走 IPC 直连本机 store；浏览器等价物就是 gateway 的
 * `/api/ui-preferences`（GET 读、PATCH 写，经代理转发并带会话凭证）。浏览器没有
 * 推送通道，另一设备 / 原生 Desktop 的改动靠「可见时轮询 + 聚焦即读」拉取
 * （与上游 webapp bridge 同策略，见 vendor `lib/browser-ui-preferences.ts`）。
 *
 * 仅 Webapp 提供此端点。Dashboard 返回 404 后保留本地偏好，避免重试和轮询
 * 持续访问同一缺失端点；不能返回空快照，否则可能覆盖本地值。
 */
import type {
  UiPreferencesBridge,
  UiPreferencesSnapshot,
  UiPreferencesWrite,
} from '@/lib/ui-preferences/sync'

import { getPrimaryConnection } from '../registry'
import { normalizeTargetUrl, webApi } from './rest'

const PATH = '/api/ui-preferences'
const POLL_MS = 10_000
const TIMEOUT_MS = 10_000

export function createWebUiPreferences(): UiPreferencesBridge {
  // Page-local: a reload probes again after the server changes capabilities.
  const missing = new Map<string, Error>()
  const request = async (payload?: UiPreferencesWrite) => {
    const target = normalizeTargetUrl(getPrimaryConnection().url)
    const unavailable = missing.get(target)
    if (unavailable) throw unavailable

    try {
      return await webApi<UiPreferencesSnapshot>({
        path: PATH,
        timeoutMs: TIMEOUT_MS,
        ...(payload ? { method: 'PATCH', body: payload } : {}),
      })
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('404:')) {
        missing.set(target, error)
      }
      throw error
    }
  }

  return {
    read: () => request(),
    write: request,
    // 聚焦/可见即读，另加低频轮询：gateway 不能推。
    onChanged: (callback) => {
      const poll = () => {
        if (document.visibilityState === 'visible') {
          request().then(callback, () => undefined)
        }
      }

      const timer = window.setInterval(poll, POLL_MS)
      window.addEventListener('focus', poll)
      document.addEventListener('visibilitychange', poll)

      return () => {
        window.clearInterval(timer)
        window.removeEventListener('focus', poll)
        document.removeEventListener('visibilitychange', poll)
      }
    },
  }
}
