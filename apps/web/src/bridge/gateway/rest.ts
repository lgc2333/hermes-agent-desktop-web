/**
 * Gateway 桥面 — REST 转发与 URL 构造。
 *
 * 从 gateway.ts 拆出（目录化重构）：代理基址解析、网关 base URL / WS 拨号
 * URL、HermesConnection 映射、错误形状、webApi REST 转发、代理 meta 查询。
 */

import type { HermesApiRequest, HermesConnection } from '@/global'

import { getConnectionById, loadRegistry, requireFileConnection } from '../registry'
import type { WebConnectionRecord } from '../registry'

/**
 * 代理基址（唯一落点，ADR-0007/0016）：SPA 由代理托管是唯一受支持拓扑，
 * 恒非空——VITE_PROXY_URL（dev：vite :5173 页面 → 代理 :6722）→ 否则
 * window.location.origin（同源即代理）。没有 null、没有构建模式分支、
 * 没有直连回退（直连模式已删除，见 ADR-0016）。
 */
export function proxyBaseUrl(): string {
  const env = import.meta.env.VITE_PROXY_URL as string | undefined

  if (env && env.trim()) {
    return env.replace(/\/+$/, '')
  }

  return window.location.origin
}

/**
 * M3：经代理的 fetch —— credentials: 'include'，让 httpOnly OAuth 会话
 * cookie（hermes_oauth_session）随请求携带（dev 跨端口同站 / 生产同源）。
 */
export function proxyFetch(input: string, init: RequestInit = {}): Promise<Response> {
  return fetch(input, { ...init, credentials: 'include' })
}

/** 网关 base URL：恒为代理（目标 gateway 经 X-Hermes-Target 头指定，ADR-0016）。 */
export function gatewayBaseUrl(): string {
  return proxyBaseUrl()
}

/** Request a gateway response without assuming a JSON payload or error shape. */
export function fetchGatewayResponse(
  path: string,
  connectionId?: null | string,
  init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> } = {},
): Promise<Response> {
  const conn = requireFileConnection(connectionId)
  return proxyFetch(`${gatewayBaseUrl()}${path}`, {
    ...init,
    headers: {
      ...init.headers,
      ...(conn.authMode === 'oauth' ? {} : { 'X-Hermes-Session-Token': conn.token }),
      'X-Hermes-Target': normalizeTargetUrl(conn.url),
    },
  })
}

/**
 * WS 拨号 URL（恒经代理，ADR-0016）：浏览器 WebSocket 无法携带自定义头，
 * 目标编码进 query（ws://proxy/api/ws?token=..&target=<encoded gateway url>）。
 */
export function wsUrlFor(conn: WebConnectionRecord): string {
  const wsBase = proxyBaseUrl().replace(/^http/, 'ws')

  // M3：OAuth 模式凭证在代理（httpOnly cookie + ws-ticket），WS 握手经
  // cookie 认证、代理 mint 单次 ticket，不带 ?token=（gated gateway 拒绝
  // token query）。
  if (conn.authMode === 'oauth') {
    return `${wsBase}/api/ws?target=${encodeURIComponent(conn.url.replace(/\/+$/, ''))}`
  }

  return `${wsBase}/api/ws?token=${encodeURIComponent(conn.token)}&target=${encodeURIComponent(conn.url.replace(/\/+$/, ''))}`
}

/** HermesConnection 渲染层实读字段（handoff §2 已核实）。 */
export function toHermesConnection(
  conn: WebConnectionRecord,
  opts: {
    /** Registry-scoped route（getConnectionFor 显式解析的连接）。 */
    connectionId?: string
    profile?: null | string
    registryScoped?: boolean
  } = {},
): HermesConnection {
  const profile = String(opts.profile ?? '').trim()

  return {
    baseUrl: gatewayBaseUrl(),
    isFullscreen: false,
    mode: 'remote',
    authMode: conn.authMode,
    nativeOverlayWidth: 0,
    remoteHost: new URL(conn.url).hostname,
    // HermesConnection.remoteKind 只接受 'cloud' | 'ssh' | 'url' ——
    // local/remote 连接都落 'url'（手填 URL 连接）。
    remoteKind: conn.kind === 'cloud' || conn.kind === 'ssh' ? conn.kind : 'url',
    source: 'settings',
    token: conn.token,
    wsUrl: wsUrlFor(conn),
    logs: [],
    windowButtonPosition: null,
    // getConnectionFor（registry-scoped）：带上连接身份 + profile，渲染层
    // 据此判定「这是注册表路由」而不是 v1 别名（global.d.ts 的 HermesApiRequest）。
    ...(opts.connectionId ? { connectionId: opts.connectionId } : {}),
    ...(profile ? { profile } : {}),
    ...(opts.registryScoped ? { registryScoped: true } : {}),
  }
}

/** 错误形状与桌面 Electron 桥一致，渲染层的 isEndpointMissingError 等靠它识别。 */
export function apiError(status: number, path: string, body: string): Error {
  const detail = (() => {
    try {
      return JSON.stringify(JSON.parse(body))
    } catch {
      return body || 'Unknown error'
    }
  })()

  if (status === 404) {
    return new Error(`404: {"detail":"No such API endpoint: ${path}"}`)
  }

  return new Error(`HTTP ${status}: ${detail}`)
}

/**
 * REST 转发。桌面端 `hermes:api` IPC 的浏览器等价物：
 *   - token 模式：X-Hermes-Session-Token 头；
 *   - 非 2xx：抛与桌面一致的错误（404 特判为 endpoint-missing）；
 *   - upload：单文件 multipart（FastAPI UploadFile 端点）。
 */
export async function webApi<T>(request: HermesApiRequest): Promise<T> {
  const conn = transferConnection(request)
  const base = gatewayBaseUrl()
  const path = request.path.startsWith('/') ? request.path : `/${request.path}`
  const method = (request.method ?? 'GET').toUpperCase()

  let init: RequestInit

  if (request.upload) {
    const form = new FormData()
    form.append(
      'file',
      new Blob([request.upload.bytes], {
        type: request.upload.contentType ?? 'application/octet-stream',
      }),
      request.upload.filename,
    )
    init = { method, body: form }
  } else {
    init = {
      method,
      ...(request.body !== undefined && method !== 'GET' && method !== 'HEAD'
        ? { body: JSON.stringify(request.body) }
        : {}),
    }
  }

  // M3：OAuth 模式浏览器不持静态 token（代理按会话注入 Bearer），
  // 只带目标；token 模式照旧带 X-Hermes-Session-Token。
  const oauth = conn.authMode === 'oauth'
  init.headers = {
    ...(init.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
    ...(oauth ? {} : { 'X-Hermes-Session-Token': conn.token }),
    // M2：目标 gateway 由每次请求携带（代理无状态，见 PLAN §6）。
    'X-Hermes-Target': conn.url.replace(/\/+$/, ''),
  }

  const controller = new AbortController()
  const timer = request.timeoutMs
    ? window.setTimeout(() => controller.abort(), request.timeoutMs)
    : undefined

  try {
    const res = await proxyFetch(`${base}${path}`, {
      ...init,
      signal: controller.signal,
    })

    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw apiError(res.status, path, body)
    }

    if (res.status === 204) {
      return undefined as T
    }

    const text = await res.text()

    if (!text) {
      return undefined as T
    }

    try {
      return JSON.parse(text) as T
    } catch {
      return text as T
    }
  } finally {
    if (timer !== undefined) {
      window.clearTimeout(timer)
    }
  }
}

// Mirror the desktop transfer URL comparison, without falling back to the primary
// connection if the saved row was deleted or edited during the transfer.
function transferConnection(request: HermesApiRequest): WebConnectionRecord {
  const expected = request.expectedTransferUrl
  if (expected === undefined && request.expectedTransferSource === undefined) {
    return getConnectionById(request.connectionId)
  }

  const conn = loadRegistry().connections.find((row) => row.id === request.connectionId)
  const transferUrl = (value?: string) => {
    try {
      const url = new URL(value ?? '')
      url.search = ''
      url.hash = ''
      url.pathname = normalizeTargetUrl(url.pathname)
      return url.href
    } catch {
      return null
    }
  }
  const reserved = transferUrl(expected)
  if (
    request.expectedTransferSource !== undefined ||
    !conn ||
    !reserved ||
    transferUrl(conn.url) !== reserved
  ) {
    throw Object.assign(new Error('The transfer gateway changed.'), {
      hermesIpc: 'transfer-target-changed',
    })
  }
  return conn
}

/** 读代理 /api/proxy/meta（默认 gateway URL 预填 + 出站白名单下发）。 */
export async function fetchProxyMeta(): Promise<{
  defaultGatewayUrl: string | null
  allowedTargets: string[]
} | null> {
  const proxy = proxyBaseUrl()

  try {
    const res = await fetch(`${proxy}/api/proxy/meta`)
    if (!res.ok) {
      return null
    }

    return (await res.json()) as {
      defaultGatewayUrl: string | null
      allowedTargets: string[]
    }
  } catch {
    return null
  }
}
/** 目标 gateway 的规范化 base URL（去尾斜杠）。 */
export function normalizeTargetUrl(url: string): string {
  return url.replace(/\/+$/, '')
}

/**
 * M5：密码 "dashboard login" 登录（经代理 /api/proxy/session/login）。
 * 成功 → 代理内存存 cookie jar 并回发 hermes_session httpOnly cookie；
 * 失败 → 抛带 gateway detail 的错误（如 "HTTP 401: Invalid credentials"）。
 */
export async function proxySessionLogin(
  target: string,
  provider: string,
  username: string,
  password: string,
): Promise<void> {
  const proxy = proxyBaseUrl()

  const res = await proxyFetch(`${proxy}/api/proxy/session/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      target: normalizeTargetUrl(target),
      provider,
      username,
      password,
    }),
  })

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { detail?: string } | null
    throw new Error(`HTTP ${res.status}${body?.detail ? `: ${body.detail}` : ''}`)
  }
}

/** M5：清密码会话（代理转发 /auth/logout + 清 jar 与 cookie）。 */
export async function proxySessionLogout(target?: string): Promise<boolean> {
  const res = await proxyFetch(`${proxyBaseUrl()}/api/proxy/session/logout`, {
    method: 'POST',
    ...(target
      ? {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target: normalizeTargetUrl(target) }),
        }
      : {}),
  })
  return res.ok
}

/** M5：查询密码会话状态（cookie + target 匹配才 connected）。 */
export async function proxySessionStatus(target: string): Promise<{
  connected: boolean
  provider: string
  username: string
}> {
  const proxy = proxyBaseUrl()

  try {
    const res = await proxyFetch(
      `${proxy}/api/proxy/session/status?target=${encodeURIComponent(normalizeTargetUrl(target))}`,
    )
    if (!res.ok) {
      return { connected: false, provider: '', username: '' }
    }

    const json = (await res.json()) as {
      connected?: boolean
      provider?: string
      username?: string
    }

    return {
      connected: Boolean(json.connected),
      provider: json.provider ?? '',
      username: json.username ?? '',
    }
  } catch {
    return { connected: false, provider: '', username: '' }
  }
}

/**
 * M5：探测 provider 形状（supports_password / display_name）。
 * 走代理（同 /api/status 探测），public 端点无鉴权。失败 → null（调用方
 * 回退到 /api/status 的 auth_providers 名字列表）。
 */
export async function probeAuthProviders(
  remoteUrl: string,
): Promise<{ name: string; displayName: string; supportsPassword: boolean }[] | null> {
  const proxy = proxyBaseUrl()

  try {
    const res = await fetch(`${proxy}/api/auth/providers`, {
      credentials: 'omit',
      headers: { 'X-Hermes-Target': normalizeTargetUrl(remoteUrl) },
    })
    if (!res.ok) {
      return null
    }

    const json = (await res.json()) as {
      providers?: {
        name?: unknown
        display_name?: unknown
        supports_password?: unknown
      }[]
    }

    if (!Array.isArray(json.providers)) {
      return null
    }

    return json.providers
      .filter((p) => p && typeof p === 'object')
      .map((p) => ({
        name: String(p.name ?? ''),
        displayName: String(p.display_name ?? p.name ?? ''),
        supportsPassword: Boolean(p.supports_password),
      }))
      .filter((p) => p.name && p.name !== 'session-token')
  } catch {
    return null
  }
}
