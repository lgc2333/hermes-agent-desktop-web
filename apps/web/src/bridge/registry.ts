/**
 * Connection registry — 连接定义 + 凭证全在浏览器（ADR-0002 / PLAN §6.1）。
 *
 * localStorage 键 `hermes-web.connections.v1`：
 *   - 默认连接指向本地 mock gateway（dev 对照端）；M2 起连接 URL 是**目标**
 *     gateway（浏览器经代理转发，代理基址由 VITE_PROXY_URL/同源决定，见
 *     gateway.ts 的 proxyBaseUrl()）；手填 URL + token 连真 serve；
 *   - token 静态长期凭证按连接存储，绝不进入任何代理/后端；
 *   - 换设备/换浏览器需重新填写（代价，ADR-0002 已接受）。
 *
 * 本模块只负责存取，不依赖 window.hermesDesktop；可单测。
 */

const CONNECTIONS_KEY = 'hermes-web.connections.v1'
const PROFILE_KEY = 'hermes-web.profile.v1'
const DEFAULT_PROFILE_ROUTE_KEY = 'hermes-web.default-profile-route.v1'

export const DEFAULT_CONNECTION_ID = 'local'

export interface WebConnectionRecord {
  id: string
  label: string
  description?: string
  kind: 'cloud' | 'local' | 'remote' | 'ssh'
  /** Gateway base URL, e.g. http://127.0.0.1:5180 */
  url: string
  authMode: 'oauth' | 'token'
  /** Static session token (token auth mode). Stored in the browser only. */
  token: string
}

/** Mirror the SSH machine note in Desktop's electron/machine-notes.ts. */
export function normalizeConnectionDescription(value?: string): string {
  return typeof value === 'string'
    ? Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, 200).join('').trim()
    : ''
}

export interface WebConnectionsStore {
  version: 1
  primary: string
  /**
   * 启动恢复策略（镜像桌面 DesktopConnectionsRegistry.launchMode）：
   * `primary` = 恒开 primary；`last-used` = 开上次成功打开的那条。
   * Web 无「启动」概念（每次页面载入都从 primary 起），但设置页的
   * Startup 开关需要可读可写（C 组，见 ADR-0027）。
   */
  launchMode: 'last-used' | 'primary'
  /** 上次成功打开过的连接（launchMode='last-used' 的落点）。 */
  lastUsed: string
  connections: WebConnectionRecord[]
}

export function defaultMockConnection(): WebConnectionRecord {
  const ws =
    (import.meta.env.VITE_MOCK_GATEWAY_WS as string | undefined) ??
    'ws://127.0.0.1:5180/gateway'
  const base = ws.replace(/^ws/, 'http').replace(/\/gateway$/, '')

  return {
    id: DEFAULT_CONNECTION_ID,
    label: 'Mock gateway',
    kind: 'remote',
    url: base,
    authMode: 'token',
    token: 'mock-token',
  }
}

function readRaw(): WebConnectionsStore | null {
  try {
    const raw = window.localStorage.getItem(CONNECTIONS_KEY)

    if (!raw) {
      return null
    }

    const parsed = JSON.parse(raw) as Partial<WebConnectionsStore>

    if (parsed?.version !== 1 || !Array.isArray(parsed.connections)) {
      return null
    }

    // launchMode/lastUsed 是后加字段：旧注册表按桌面同款规则归一化
    // （默认 primary；lastUsed 指向已不存在的连接时回落到 primary）。
    const primary = String(parsed.primary ?? '')
    const storedLastUsed = String(parsed.lastUsed ?? '')

    return {
      version: 1,
      primary,
      launchMode: parsed.launchMode === 'last-used' ? 'last-used' : 'primary',
      lastUsed: parsed.connections.some((c) => c.id === storedLastUsed)
        ? storedLastUsed
        : primary,
      connections: parsed.connections,
    }
  } catch {
    return null
  }
}

function writeRaw(store: WebConnectionsStore): void {
  try {
    window.localStorage.setItem(CONNECTIONS_KEY, JSON.stringify(store))
  } catch {
    // localStorage unavailable (private mode / quota) — registry stays in-memory.
  }
}

/** Registry 读取；首次访问时播种默认 mock 连接（幂等）。 */
export function loadRegistry(): WebConnectionsStore {
  const existing = readRaw()

  if (existing) {
    return existing
  }

  const seeded: WebConnectionsStore = {
    version: 1,
    primary: DEFAULT_CONNECTION_ID,
    launchMode: 'primary',
    lastUsed: DEFAULT_CONNECTION_ID,
    connections: [defaultMockConnection()],
  }
  writeRaw(seeded)

  return seeded
}

export function getPrimaryConnection(): WebConnectionRecord {
  const registry = loadRegistry()

  return (
    registry.connections.find((c) => c.id === registry.primary) ??
    registry.connections[0] ??
    defaultMockConnection()
  )
}

export function getConnectionById(id?: null | string): WebConnectionRecord {
  const normalized = String(id ?? '').trim()

  if (!normalized) {
    return getPrimaryConnection()
  }

  const registry = loadRegistry()

  return (
    registry.connections.find((c) => c.id === normalized) ??
    (normalized === DEFAULT_CONNECTION_ID
      ? defaultMockConnection()
      : getPrimaryConnection())
  )
}

export function saveRegistry(store: WebConnectionsStore): void {
  writeRaw(store)
}

export function upsertConnection(record: WebConnectionRecord): WebConnectionsStore {
  const registry = loadRegistry()
  const index = registry.connections.findIndex((c) => c.id === record.id)

  if (index >= 0) {
    registry.connections[index] = record
  } else {
    registry.connections.push(record)
  }
  saveRegistry(registry)

  return registry
}

export function removeConnection(id: string): WebConnectionsStore {
  const registry = loadRegistry()
  registry.connections = registry.connections.filter((c) => c.id !== id)

  if (registry.primary === id) {
    registry.primary = registry.connections[0]?.id ?? DEFAULT_CONNECTION_ID
  }

  // 与上游 connection-registry.ts 一致：删掉 lastUsed 指向的连接时回落 primary。
  if (registry.lastUsed === id) {
    registry.lastUsed = registry.primary
  }
  saveRegistry(registry)

  return registry
}

/**
 * 注册表能否解析该 id —— 含**隐式** `local`（不在 connections 数组里，
 * 由 `getConnectionById` 合成，见 DEFAULT_CONNECTION_ID）。
 */
export function hasConnection(id: string): boolean {
  const normalized = String(id ?? '').trim()

  if (!normalized) {
    return false
  }

  return (
    normalized === DEFAULT_CONNECTION_ID ||
    loadRegistry().connections.some((c) => c.id === normalized)
  )
}

/**
 * 未知连接 id 的统一报错（上游 `registryDialConnectionId` 文案）。三处共用
 * （setPrimaryConnection / setLastUsedConnection / gateway 的 registry 路由），
 * 免得文案漂移——测试与 ADR 都引这句原文。
 */
export function unknownConnectionIdError(id: string): Error {
  return new Error(`No connection with id "${String(id ?? '')}".`)
}

/** An explicitly routed file request must never fall back to another gateway. */
export function requireFileConnection(id?: null | string): WebConnectionRecord {
  const selected = id?.trim()
  if (selected && !hasConnection(selected)) throw unknownConnectionIdError(selected)
  return getConnectionById(selected)
}

/**
 * 切换 primary。**只改 primary**（上游 `setPrimaryConnection`
 * connection-registry.ts 同款）：`lastUsed` 由渲染层在成功切换后
 * 单独调 `setLastUsed` 记录（store/connections.ts），不在这里代劳。未知 id 抛错。
 */
export function setPrimaryConnection(id: string): WebConnectionsStore {
  if (!hasConnection(id)) {
    throw unknownConnectionIdError(id)
  }

  const registry = loadRegistry()
  registry.primary = id
  saveRegistry(registry)

  return registry
}

/** 启动恢复策略（C 组）：`last-used` | `primary`；非法值抛错（上游同款）。 */
export function setLaunchMode(mode: string): WebConnectionsStore {
  const registry = loadRegistry()

  if (mode !== 'last-used' && mode !== 'primary') {
    throw new Error(`Unknown connection launch mode "${String(mode)}".`)
  }

  registry.launchMode = mode
  saveRegistry(registry)

  return registry
}

/**
 * 记下最近成功打开的连接（`launchMode='last-used'` 的落点）。未知 id 抛错
 * （上游 `setLastUsedConnection` connection-registry.ts 同款）；
 * 渲染层调用点本就吞错（store/connections.ts），不会把成功切换判成失败。
 */
export function setLastUsedConnection(id: string): WebConnectionsStore {
  if (!hasConnection(id)) {
    throw unknownConnectionIdError(id)
  }

  const registry = loadRegistry()
  registry.lastUsed = id
  saveRegistry(registry)

  return registry
}

// ── Profile preference (renderer's DesktopActiveProfile twin) ──────────────

export function readProfilePreference(): string | null {
  try {
    return window.localStorage.getItem(PROFILE_KEY)
  } catch {
    return null
  }
}

export function writeProfilePreference(name: string | null): void {
  try {
    if (name) {
      window.localStorage.setItem(PROFILE_KEY, name)
    } else {
      window.localStorage.removeItem(PROFILE_KEY)
    }
  } catch {
    // ignore — preference is best-effort
  }
}

// ── Default profile route preference (DesktopProfileRoute) ─────────────────

export function readDefaultProfileRoute():
  import('@/global').DesktopProfileRoute | null {
  try {
    const raw = window.localStorage.getItem(DEFAULT_PROFILE_ROUTE_KEY)

    if (!raw) {
      return null
    }

    const parsed = JSON.parse(raw) as import('@/global').DesktopProfileRoute

    return typeof parsed?.profile === 'string'
      ? { connectionId: parsed.connectionId ?? null, profile: parsed.profile }
      : null
  } catch {
    return null
  }
}

export function writeDefaultProfileRoute(
  route: import('@/global').DesktopProfileRoute | null,
): void {
  try {
    if (route && typeof route.profile === 'string') {
      window.localStorage.setItem(DEFAULT_PROFILE_ROUTE_KEY, JSON.stringify(route))
    } else {
      window.localStorage.removeItem(DEFAULT_PROFILE_ROUTE_KEY)
    }
  } catch {
    // ignore — preference is best-effort
  }
}
