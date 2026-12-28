/**
 * Class 1 — 浏览器原生等价的桥面。
 *
 * 这些能力在浏览器里直接有对应物，不做拒绝面（denied），全部实现：
 *   - clipboard：navigator.clipboard + execCommand('copy') 降级；
 *   - openExternal / openPreviewInBrowser：window.open；
 *   - fetchLinkTitle：fetch + DOMParser（CORS 受限时返回 ''，与桌面语义一致）；
 *   - notify：Notification API（权限拒绝时静默降级）；
 *   - selectPaths：浏览器 File 拿不到 gateway 侧路径 → 打开本机文件选择框，
 *     选中文件经 saveImageFile 转为 web-blob:// 虚拟路径返回（File 仅存内存
 *     引用、随用随读零落盘；「＋」菜单文件/图片入口）；
 *   - zoom：浏览器级缩放（document.body.style.zoom）；
 *   - reportRendererError：console.error（错误边界兜底日志）；
 *   - openBrowserWindow/onBrowserPopoutClosed：同源新 tab + opener-side
 *     close watcher；
 *   - saveImageFromUrl：fetch → blob → a[download] 浏览器下载（ADR-0010，
 *     此前 denied 返回 false 会吞掉渲染层的下载 fallback）；
 *   - getOnBattery/onBatteryChanged：navigator.getBattery（无 API 时恒 AC）。
 *   - saveImageFile / saveImageBuffer / readFileDataUrl / releaseBlobFile：
 *     附件字节存储二分（ADR-0020，见下方实现注释）；
 *   - savePastedText：大段纯文本粘贴 → `.txt` 虚拟附件（文本落 OPFS，
 *     与附件同链路，见下方实现注释）。
 */

import type {
  DesktopMachineProfile,
  DesktopMarketplaceSearchItem,
  DesktopMarketplaceThemeResult,
  ExternalOpenFailedPayload,
  HermesSelectPathsOptions,
} from '@/global'

import { OpfsBlobStore } from './blob-store'
import type { AttachmentBlobStore } from './blob-store'
import { fetchMarketplaceThemes, searchMarketplaceThemes } from './vscode-marketplace'

// 上游 2026-09-12：`HermesNotification` 从 global.d.ts 迁到
// electron/notification-types.ts（electron 侧，在 '@' 别名树之外）。通知负载
// 形状本就由桥面签名定义 → 从桥成员派生，零复制，随上游同步自动对齐。
type HermesNotification = Parameters<Window['hermesDesktop']['notify']>[0]

// ── 渲染层日志环形缓冲（`logLine` / `getRecentLogs`，C 组 + ADR-0027）────────
// 桌面端 logLine 把行追加进 <HERMES_LOG>/desktop.log；浏览器没有日志文件，
// 用内存环形缓冲承接（logLine + 错误边界的 reportRendererError 都写这里），
// getRecentLogs 从同一处读回，诊断面板因此有内容而不是只有最后一条错误。
// 注意：缓冲是**模块级**（跨 BrowserAdapter 实例共享）——生产只有一个桥实例，
// 测试用 resetLogRing() 复位。
const LOG_RING_MAX = 500
const logRing: string[] = []

/**
 * 通知「点击激活」负载（上游 global.d.ts 的 `onNotificationActivate`）。
 * `actionId` 恒不派发：页内 `new Notification` 没有按钮语义（那是 ServiceWorker
 * `registration.showNotification` 的能力），见 onNotificationActivate 注释。
 */
export interface NotificationActivatePayload {
  actionId?: string
  activate?: string
  notifyId?: string
  tag?: string
}

/** 追加一行（超限丢弃最旧；`getRecentLogs` 与错误边界共用）。 */
export function pushLogLine(line: string): void {
  const text = String(line ?? '')

  if (!text) {
    return
  }

  logRing.push(text)

  if (logRing.length > LOG_RING_MAX) {
    logRing.splice(0, logRing.length - LOG_RING_MAX)
  }
}

/** 测试用：清空环形缓冲。 */
export function resetLogRing(): void {
  logRing.length = 0
}

/**
 * Web 的「平台」标识。`DesktopMachineProfile.platform` 是 NodeJS.Platform
 * （封闭字面量联合），没有浏览器成员，且渲染层**从不读它**（唯一消费点是
 * i18n/context.tsx:201 的 `machineProfile?.locale`）—— 这里显式声明一次，
 * 避免在方法体里散布 `as unknown as`。
 */
const WEB_PLATFORM = 'web' as unknown as DesktopMachineProfile['platform']

/**
 * 图片 URL → PNG Blob（Chromium 的 `ClipboardItem` 只接受 image/png，
 *  非 PNG 需 canvas 重编码）。同源图（附件走代理 REST / data: / web-blob:）
 *  可行；跨域图被 CORS 挡住 → null（调用方静默，见 ADR-0027）。
 */
async function imageUrlToPngBlob(url: string): Promise<Blob | null> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })

  if (!res.ok) {
    return null
  }

  const blob = await res.blob()

  if (blob.type === 'image/png') {
    return blob
  }

  const bitmap = await createImageBitmap(blob)
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const context = canvas.getContext('2d')

  if (!context) {
    return null
  }

  context.drawImage(bitmap, 0, 0)
  bitmap.close()

  return await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/png'),
  )
}

function safeLocalStorageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // ignore
  }
}

function safeLocalStorageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

/** execCommand 降级：旧浏览器 / 非安全上下文没有 navigator.clipboard。 */
function legacyWriteClipboard(text: string): boolean {
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.focus()
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)

    return ok
  } catch {
    return false
  }
}

function legacyReadClipboard(): string {
  try {
    const area = document.createElement('textarea')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.focus()
    document.execCommand('paste')
    const text = area.value
    document.body.removeChild(area)

    return text
  } catch {
    return ''
  }
}

export class BrowserAdapter {
  /** 扩展名 → MIME（虚拟 blob 文件的类型推断）。 */
  static readonly EXT_MIME_TYPES: Record<string, string> = {
    '.bmp': 'image/bmp',
    '.gif': 'image/gif',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.webp': 'image/webp',
  }

  /** 下载文件名兜底扩展名（blob MIME → 扩展名，与 vendor use-image-download 一致）。 */
  static readonly IMAGE_MIME_EXTENSIONS: Record<string, string> = Object.fromEntries(
    Object.entries(BrowserAdapter.EXT_MIME_TYPES).map(([ext, mime]) => [mime, ext]),
  )

  /**
   * 虚拟路径 → File 引用（ADR-0020：拖入文件保留引用，零常驻字节，
   *  随用随读 arrayBuffer() 瞬态 b64 读完即弃；页面消亡即清）。
   */
  private readonly blobFiles = new Map<string, File>()
  private readonly storedBlobs = new Map<string, { key: string; type: string }>()

  /**
   * VS Code Marketplace 主题供应商（vscode-marketplace.ts，浏览器直连官方
   * gallery 接口 + VSIX CDN，二者均回显 Access-Control-Allow-Origin:*）。
   * 渲染层拿到原始主题 JSON 后自行转换/持久化（与桌面同一套 install.ts）。
   */
  readonly themes = {
    searchMarketplace: (query: string): Promise<DesktopMarketplaceSearchItem[]> =>
      searchMarketplaceThemes(query),
    fetchMarketplace: (id: string): Promise<DesktopMarketplaceThemeResult> =>
      fetchMarketplaceThemes(id),
  }

  private readonly blobStore: AttachmentBlobStore

  /** 外部打开失败（弹窗被拦）订阅者 —— 见 onExternalOpenFailed。 */
  private readonly externalOpenFailedListeners = new Set<
    (payload: ExternalOpenFailedPayload) => void
  >()

  /** 通知点击激活订阅者 —— 见 onNotificationActivate（C 组）。 */
  private readonly notificationActivateListeners = new Set<
    (payload: NotificationActivatePayload) => void
  >()

  /** 最近一次右键手势命中的图片 URL（`contextMenuCopyImage` 的输入）。 */
  private lastContextMenuImageUrl: string | null = null

  constructor(blobStore: AttachmentBlobStore = new OpfsBlobStore()) {
    this.blobStore = blobStore
    // 页面载入初始化：清空 web-blobs/ 目录（上一页残留附件，ADR-0020）。
    void this.blobStore.clearAll().catch(() => undefined)
    // 图片右键「复制图片」需要「最后一次 contextmenu 手势下的图片」——桌面端
    // 由 Chromium 在主进程侧记住坐标；浏览器侧自己记（capture 阶段，早于
    // 渲染层自定义菜单的处理器，且不受 stopPropagation 影响）。
    document.addEventListener('contextmenu', this.trackContextMenuImage, true)
  }

  private readonly trackContextMenuImage = (event: Event): void => {
    const target = event.target
    const image = target instanceof Element ? target.closest('img') : null
    const src = image instanceof HTMLImageElement ? image.src.trim() : ''

    this.lastContextMenuImageUrl = src || null
  }

  private browserPopoutChannel(): BroadcastChannel | null {
    try {
      return new BroadcastChannel('hermes-web.browser-popout')
    } catch {
      return null
    }
  }

  async requestMicrophoneAccess(): Promise<boolean> {
    // ADR-0022：语音放行——浏览器 getUserMedia 原生处理权限（一次性弹窗）；
    // 无 MediaDevices/录音环境时返回 false（use-mic-recorder 拒绝启动）。
    return Boolean(navigator.mediaDevices?.getUserMedia)
  }

  async readClipboard(): Promise<string> {
    try {
      if (navigator.clipboard?.readText) {
        return await navigator.clipboard.readText()
      }
    } catch {
      // Permission denied or insecure context — fall through to legacy.
    }

    return legacyReadClipboard()
  }

  async writeClipboard(text: string): Promise<boolean> {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)

        return true
      }
    } catch {
      // fall through to legacy
    }

    return legacyWriteClipboard(text)
  }

  async openExternal(url: string): Promise<void> {
    this.openAndReport(url)
  }

  async openPreviewInBrowser(url: string): Promise<void> {
    this.openAndReport(url)
  }

  /**
   * 开新 tab + 拦截广播（openExternal / openPreviewInBrowser 共用）。
   *
   * 不能直接用 `window.open(url, '_blank', 'noopener,noreferrer')`：按规范带
   * `noopener` 时它恒返回 null（Chromium 154/155 实测），"成功打开"与"被弹窗
   * 拦截"因此无法区分，每次点击都误报 onExternalOpenFailed（ADR-0028）。改为：
   *   1. 先开 about:blank 拿 handle —— 返回 null 才是真被拦（无手势 / 弹窗设置）；
   *   2. `win.opener = null` —— 等价 noopener 隔离（目标页拿不到可用 opener）；
   *   3. 在空文档注入 `rel="noreferrer"` 锚点并 click()（同窗口导航，非新弹窗）
   *      —— 实测目标站收不到 Referer，对齐桌面 shell.openExternal 的语义。
   */
  private openAndReport(url: string): void {
    const win = window.open('about:blank', '_blank')

    if (!win) {
      this.notifyExternalOpenFailed(url)

      return
    }

    this.navigateOpenedTab(win, url)
  }

  /**
   * 让已开的空 tab 导航到 url（见 openAndReport）。空文档不可写时（老浏览器 /
   * 测试桩）退回 `location.replace`：落点仍正确，只是会带上来源页 Referer。
   */
  private navigateOpenedTab(win: Window, url: string): void {
    try {
      win.opener = null

      const anchor = win.document.createElement('a')
      anchor.href = url
      anchor.rel = 'noreferrer'
      win.document.body.appendChild(anchor)
      anchor.click()
    } catch {
      try {
        win.location.replace(url)
      } catch {
        // 目标页已在新 tab 里，浏览器自行处理，无需额外动作。
      }
    }
  }

  // ── 外部打开失败（弹窗拦截）广播 + 图片右键复制 ─────────────────────────

  private notifyExternalOpenFailed(url: string): void {
    const payload: ExternalOpenFailedPayload = {
      url,
      message: 'Hermes Web: the browser blocked the new tab',
    }

    for (const listener of [...this.externalOpenFailedListeners]) {
      try {
        listener(payload)
      } catch {
        // 单个订阅者抛错不影响其它订阅者。
      }
    }
  }

  onExternalOpenFailed(
    callback: (payload: ExternalOpenFailedPayload) => void,
  ): () => void {
    this.externalOpenFailedListeners.add(callback)

    return () => {
      this.externalOpenFailedListeners.delete(callback)
    }
  }

  /**
   * 图片右键「复制图片」（死菜单项的 Web 实现）：取最近一次 contextmenu 手势
   * 命中的图片 → fetch 字节 → PNG → 写系统剪贴板。同源图可行（附件走同源代理
   * REST / data: / web-blob:），跨域图被 CORS 挡住（新增代理字节端点会引入
   * SSRF 面，ADR-0027 明确不做）→ 静默返回。
   */
  async contextMenuCopyImage(): Promise<void> {
    const url = this.lastContextMenuImageUrl

    if (!url) {
      return
    }

    try {
      const png = await imageUrlToPngBlob(url)

      if (!png) {
        return
      }

      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
    } catch (error) {
      // 无 ClipboardItem / 无权限 / 跨域 → best-effort，记一行日志便于诊断。
      pushLogLine(
        `[context-menu:copy-image] ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  /**
   * 机器画像（首启 UI 语言推断）。渲染层只读 `locale`
   * （i18n/context.tsx:201 → resolveInitialLocale）。浏览器没有桌面主进程的
   * 机器事实：ageDays/username/release 留空，platform 标 'web'
   * （DesktopMachineProfile.platform 是 NodeJS.Platform，Web 无此概念 →
   * 断言转换）。
   */
  async getMachineProfile(): Promise<DesktopMachineProfile> {
    return {
      ageDays: null,
      arch: '',
      locale: navigator.language || '',
      platform: WEB_PLATFORM,
      release: '',
      username: '',
    }
  }

  /**
   * YouTube 嵌入包装页 origin：桌面是 file:// renderer 的 loopback 源；Web 页面
   * 本身就是 http(s) origin（`hasHttpOrigin()` 为真 → 渲染层短路不调用），
   * 实现只为把可选面补齐（返回值即当前 origin）。
   */
  async getEmbedHostOrigin(): Promise<string> {
    return window.location.origin
  }

  // ── 窗口：用「新 tab」实现桌面「新窗口」语义 ───────────────────────────────
  // 桌面 `openWindow()`（⌘⇧N）开一个完整对等 BrowserWindow；`openSessionWindow`
  // 开一个 `?win=secondary#/<id>` 的副会话窗口。两者在浏览器里都是开一个**同源
  // 新 tab**：同源自动继承 localStorage 连接注册表 + httpOnly 认证 cookie（代理域
  // per-target），天然是同一 gateway 的 peer 实例，凭证零搬运。副会话 URL 契约与
  // 桌面 buildSessionWindowUrl 完全同构（query 在 `#` 前，HashRouter 路由在 `#` 后）。

  /** 当前 SPA 基址（含部署子路径），用于开新 tab。 */
  private windowBaseUrl(): string {
    const path = window.location.pathname.replace(/\/$/, '')
    return `${window.location.origin}${path}/`
  }

  async openSessionWindow(
    sessionId: string,
    opts?: { watch?: boolean },
  ): Promise<{ error?: string; ok: boolean }> {
    const query = `?win=secondary${opts?.watch ? '&watch=1' : ''}`
    const route = `#/${encodeURIComponent(sessionId)}`
    // 同步段开窗（保留用户手势，避免弹窗拦截——见 AGENTS 常见坑）。
    const win = window.open(`${this.windowBaseUrl()}${query}${route}`, '_blank')

    if (!win) {
      return {
        ok: false,
        error: 'Hermes Web: the new tab was blocked by the browser',
      }
    }

    return { ok: true }
  }

  async openWindow(
    _options?: import('@/global').DesktopProfileRoute,
  ): Promise<{ error?: string; ok: boolean }> {
    const win = window.open(this.windowBaseUrl(), '_blank')

    if (!win) {
      return {
        ok: false,
        error: 'Hermes Web: the new tab was blocked by the browser',
      }
    }

    return { ok: true }
  }

  async openBrowserWindow(tabId: string): Promise<{ error?: string; ok: boolean }> {
    const tab = tabId.trim()

    if (!tab) {
      return { ok: false, error: 'invalid-tab-id' }
    }

    const win = window.open(
      `${this.windowBaseUrl()}?win=browser&tab=${encodeURIComponent(tab)}#/`,
      '_blank',
    )

    if (!win) {
      return {
        ok: false,
        error: 'Hermes Web: the browser pop-out tab was blocked by the browser',
      }
    }

    this.watchOpenedBrowserTab(tab, win)

    return { ok: true }
  }

  private watchOpenedBrowserTab(tabId: string, win: Window): void {
    const channel = this.browserPopoutChannel()

    if (!channel) {
      return
    }

    const timer = window.setInterval(() => {
      if (!win.closed) {
        return
      }

      window.clearInterval(timer)
      channel.postMessage({ kind: 'closed', tabId })
      channel.close()
    }, 1000)
  }

  onBrowserPopoutClosed(callback: (tabId: string) => void): () => void {
    const channel = this.browserPopoutChannel()

    if (!channel) {
      return () => undefined
    }

    const listener = (event: MessageEvent<unknown>) => {
      const payload = event.data as { kind?: unknown; tabId?: unknown }

      if (payload?.kind === 'closed' && typeof payload.tabId === 'string') {
        callback(payload.tabId)
      }
    }

    channel.addEventListener('message', listener)

    return () => {
      channel.removeEventListener('message', listener)
      channel.close()
    }
  }

  async fetchLinkTitle(url: string): Promise<string> {
    try {
      const res = await fetch(url, {
        mode: 'cors',
        signal: AbortSignal.timeout(10_000),
      })

      if (!res.ok) {
        return ''
      }

      const html = await res.text()
      const doc = new DOMParser().parseFromString(html, 'text/html')
      const title = doc.querySelector('title')?.textContent?.trim()

      return title ?? ''
    } catch {
      // CORS 受限 / 网络失败 —— 与桌面"取不到就空"语义一致。
      return ''
    }
  }

  async notify(payload: HermesNotification): Promise<boolean> {
    if (!('Notification' in window)) {
      return false
    }

    try {
      if (Notification.permission === 'granted') {
        this.displayNotification(payload)

        return true
      }

      if (Notification.permission === 'default') {
        const permission = await Notification.requestPermission()

        if (permission === 'granted') {
          this.displayNotification(payload)

          return true
        }
      }
    } catch {
      // Some browsers throw on Notification construction in odd contexts.
    }

    return false
  }

  /**
   * C 组：插件/会话通知的「点击激活」回调（上游可选面 onNotificationActivate）。
   * 浏览器 Notification 只有点击一种交互（无 action 按钮语义，那是 ServiceWorker
   * registration.showNotification 的能力）→ 只回传可跳转字段，actionId 恒不派发。
   * 没有可跳转目标时不订阅 onclick，避免渲染层收到空 payload 白跑一次。
   */
  onNotificationActivate(
    callback: (payload: NotificationActivatePayload) => void,
  ): () => void {
    this.notificationActivateListeners.add(callback)

    return () => {
      this.notificationActivateListeners.delete(callback)
    }
  }

  private displayNotification(payload: HermesNotification): void {
    const notification = new Notification(payload.title ?? 'Hermes', {
      body: payload.body,
      silent: payload.silent ?? true,
      tag: payload.tag,
    })

    const activate = payload.activate
    const notifyId = payload.notifyId
    const tag = payload.tag

    if (!activate && !notifyId) {
      return
    }

    notification.onclick = () => {
      // 点击即把窗口前置（桌面端点通知会聚焦主窗口）。
      try {
        window.focus()
      } catch {
        // 某些上下文禁止 focus —— 忽略。
      }

      for (const listener of [...this.notificationActivateListeners]) {
        try {
          listener({ activate, notifyId, tag })
        } catch (error) {
          pushLogLine(
            `[notification:activate] ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
  }

  async selectPaths(options?: HermesSelectPathsOptions): Promise<string[]> {
    // 浏览器 File 没有 gateway 侧路径。选中文件经 saveImageFile 持久化为
    // web-blob:// 虚拟路径返回，让渲染层的路径型附加链路（attachContextFilePath /
    // attachImagePath → readFileDataUrl 组合层，ADR-0020）在 Web 走通——「＋」
    // 菜单的文件/图片即此入口。目录（directories）对远端聊天无意义 → 空。
    if (options?.directories) {
      return []
    }

    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = options?.multiple !== false

    const accept = options?.filters
      ?.map((f) => f.extensions.map((ext) => `.${ext.replace(/^\./, '')}`).join(','))
      .filter(Boolean)
      .join(',')

    if (accept) {
      input.accept = accept
    }

    const files = await new Promise<File[]>((resolve) => {
      input.addEventListener('change', () => resolve(Array.from(input.files ?? [])))
      input.addEventListener('cancel', () => resolve([]))
      input.click()
    })

    const paths: string[] = []

    for (const file of files) {
      const saved = await this.saveImageFile(file, file.name || 'file')

      if (saved) {
        paths.push(saved)
      }
    }

    return paths
  }

  getPathForFile(): string {
    return ''
  }

  async getZoom(): Promise<{ level: number; percent: number }> {
    return { level: 1, percent: 100 }
  }

  setZoomPercent(_percent: number): void {
    // Browser pages can't meaningfully zoom the Electron window; the layout
    // is responsive. Keep the interface present so the statusbar zoom pill
    // stays truthful (always 100%).
  }

  onZoomChanged(
    _callback: (payload: { level: number; percent: number }) => void,
  ): () => void {
    return () => undefined
  }

  reportRendererError(report: {
    label: string
    boundary: string
    message: string
    componentStack: string
  }): void {
    console.error(
      '[hermes-web renderer error]',
      report.label,
      report.boundary,
      report.message,
      report.componentStack,
    )
    safeLocalStorageSet(
      'hermes-web.last-renderer-error',
      JSON.stringify({ ...report, at: Date.now() }).slice(0, 4000),
    )
    // 与 logLine 同一环形缓冲：诊断面板（getRecentLogs）能看到完整时间线。
    pushLogLine(
      `[renderer error:${report.label}] ${report.boundary}: ${report.message}`,
    )
  }

  /** 桌面端把行追加进 desktop.log；Web 写内存环形缓冲（见 pushLogLine）。 */
  logLine(line: string): void {
    pushLogLine(line)
  }

  getRecentLogs(): { path: string; lines: string[] } {
    // 环形缓冲是主来源（logLine + 错误边界都写这里）；冷启动且从未写过日志时
    // 回落到上次错误记录的 localStorage 快照。
    if (logRing.length > 0) {
      return { path: 'memory://hermes-web.log', lines: [...logRing] }
    }

    const raw = safeLocalStorageGet('hermes-web.last-renderer-error')

    return {
      path: 'localStorage://hermes-web.last-renderer-error',
      lines: raw ? [raw] : [],
    }
  }

  /**
   * 保存图片 = 浏览器下载（ADR-0010：此前 denied 返回 false 被渲染层当作
   * "用户取消"，use-image-download 的浏览器下载 fallback 永远走不到）。
   * 语义与桌面"保存对话框"对齐：成功返回 true（渲染层通知已保存），失败
   * 返回 false（静默，与桌面取消一致）。
   */
  async saveImageFromUrl(url: string): Promise<boolean> {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })

      if (!res.ok) {
        return false
      }

      const blob = await res.blob()
      const base =
        decodeURIComponent(url.split(/[\\/]/).pop() ?? '').split('?')[0] || 'image'
      const ext =
        BrowserAdapter.IMAGE_MIME_EXTENSIONS[
          blob.type.split(';')[0].trim().toLowerCase()
        ] ?? ''
      const href = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = href
      link.download = /\.[a-z0-9]{2,5}$/i.test(base) ? base : base + ext
      link.rel = 'noopener noreferrer'
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(href), 30_000)

      return true
    } catch {
      return false
    }
  }

  // ── 电池（navigator.getBattery，非标准 API，类型自行声明）───────────────

  async getOnBattery(): Promise<boolean> {
    try {
      const battery = await (navigator as BatteryNavigator).getBattery?.()

      return battery ? !battery.charging : false
    } catch {
      return false
    }
  }

  onBatteryChanged(callback: (onBattery: boolean) => void): () => void {
    let unsub = () => undefined

    try {
      void (navigator as BatteryNavigator)
        .getBattery?.()
        .then((battery) => {
          if (!battery) {
            return
          }

          const onChange = () => callback(!battery.charging)
          battery.addEventListener('chargingchange', onChange)
          battery.addEventListener('levelchange', onChange)
          unsub = () => {
            battery.removeEventListener('chargingchange', onChange)
            battery.removeEventListener('levelchange', onChange)
          }
        })
        .catch(() => undefined)
    } catch {
      // 无 Battery API —— 保持恒 AC（false），与 denied 行为一致。
    }

    return unsub
  }

  // ── 附件字节存储（ADR-0020：File 引用 + OPFS；0012 的存储介质延伸）────────
  // 浏览器 File 没有 gateway 侧路径；把附件字节存成“虚拟路径”让渲染层的本地
  // 路径模型（attachImageBlob/attachFileBlob → attachImagePath/attachContextFilePath
  // → attachmentPreviewDataUrl → readFileDataUrl）在 Web 上走通，提交时
  // image.attach_bytes / file.attach 复用 data_url（上游 remote 链路原生支持）。
  //
  // 存储模型二分（ADR-0020）：
  //   - 拖入的 File 磁盘-backed、零常驻字节 → 保留引用存 blobFiles Map，
  //     读时 arrayBuffer() 瞬态进 b64，读完即弃；chip 移除 releaseBlobFile
  //     释放（Map.delete），残留由页面刷新兜底（Map 随页面消亡）。
  //   - 纯内存字节（粘贴图片 / HTML 预览拼接）→ OPFS web-blobs/ 目录落盘
  //     （页面载入初始化清空，无 TTL）；读时 getFile() 瞬态进 b64。
  // 虚拟路径统一 web-blob://attach/<id>/<name>：<id> 仅 Web 内部存储身份
  // （只查已登记路径，不把路径解释成 OPFS 文件名），真实文件名永远落在末段——渲染层的
  // pathLabel / imageFilenameFromPath 取 basename 即得干净文件名，不把 <id>
  // 泄漏进上传到 gateway 的 name / filename（桌面端无此前缀）。

  /**
   * 保存附件 File/Blob：File → 保留引用；Blob → OPFS 流式写盘。
   * 返回虚拟路径（web-blob://attach/<id>/<name>）；失败返回 ''。
   */
  async saveImageFile(blob: Blob, name: string): Promise<string> {
    try {
      // A stale handle must not resolve to a same-named file after reload or in another tab.
      const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) =>
        n.toString(16).padStart(8, '0'),
      ).join('')
      const safeName = sanitizeBlobName(name)
      // basename 保留干净文件名；OPFS 扁平键从登记项读取，不解析调用方路径。
      const path = `web-blob://attach/${id}/${safeName}`

      if (blob instanceof File) {
        this.blobFiles.set(path, blob)
      } else {
        const key = `${id}-${safeName}`
        await this.blobStore.write(key, blob)
        this.storedBlobs.set(path, { key, type: blob.type })
      }

      return path
    } catch {
      return ''
    }
  }

  /**
   * 大段纯文本粘贴 → `.txt` 附件（上游 2026-09-12 新增**必填**桥面
   * `savePastedText`）。桌面主进程写 userData/composer-pastes/ 并返回本地
   * 路径；浏览器没有 gateway 侧路径 → 与保存附件同款：文本落 OPFS
   * web-blobs/，返回虚拟路径（干净 basename，ADR-0020/0024）。渲染层随后走
   * 同一条 `@file:` 附件链路（提交时经 readFileDataUrl 读回 data_url）。
   * 失败返回 ''（渲染层退回内联粘贴，与桌面写盘失败同语义）。
   */
  async savePastedText(text: string): Promise<string> {
    try {
      if (!text) {
        return ''
      }

      return await this.saveImageFile(
        new Blob([text], { type: 'text/plain' }),
        pastedTextFileName(),
      )
    } catch {
      return ''
    }
  }

  /** 保存图片字节（保持签名，兼容 HTML 预览调用方）：bytes → Blob → OPFS 写。 */
  async saveImageBuffer(data: ArrayBuffer | Uint8Array, ext: string): Promise<string> {
    try {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
      const mime =
        BrowserAdapter.EXT_MIME_TYPES[ext.toLowerCase()] ?? 'application/octet-stream'
      // slice 出独立 ArrayBuffer：Uint8Array<ArrayBufferLike> 不能直接作 BlobPart。
      const buffer = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer
      const extSafe = ext.startsWith('.') ? ext : `.${ext}`

      return this.saveImageFile(new Blob([buffer], { type: mime }), `image${extSafe}`)
    } catch {
      return ''
    }
  }

  /** 释放虚拟附件字节：File → Map.delete；OPFS → remove()。 */
  async releaseBlobFile(filePath: string): Promise<void> {
    this.blobFiles.delete(filePath)
    const entry = this.storedBlobs.get(filePath)
    if (entry) {
      this.storedBlobs.delete(filePath)
      await this.blobStore.remove(entry.key).catch(() => undefined)
    }
  }

  /** Only exact, live handles issued by saveImageFile may read browser attachment bytes. */
  async readAttachmentBlob(filePath: string): Promise<Blob | null> {
    const file = this.blobFiles.get(filePath)
    if (file) return file
    const entry = this.storedBlobs.get(filePath)
    if (!entry) return null
    const blob = await this.blobStore.read(entry.key).catch(() => null)
    if (!blob || this.storedBlobs.get(filePath) !== entry) return null
    // OPFS returns a File whose MIME may have been inferred from its name.
    return blob.type === entry.type ? blob : blob.slice(0, blob.size, entry.type)
  }

  /** Legacy preview/data_url consumers use the same browser attachment handles. */
  async readFileDataUrl(filePath: string): Promise<string> {
    try {
      const blob = await this.readAttachmentBlob(filePath)
      return blob ? await blobToDataUrl(blob) : ''
    } catch {
      // 读失败按未命中处理（与桌面取不到返回空一致）。
      return ''
    }
  }

  /**
   * 粘贴剪贴板图片：ClipboardItem → 虚拟路径（无图片 / 无权限返回 ''，
   *  渲染层提示 noClipboardImage，与桌面一致）。
   */
  async saveClipboardImage(): Promise<string> {
    try {
      const items = await navigator.clipboard?.read?.()

      if (!items) {
        return ''
      }

      for (const item of items) {
        const type = item.types.find((t) => t.startsWith('image/'))

        if (!type) {
          continue
        }

        const blob = await item.getType(type)
        const ext =
          Object.entries(BrowserAdapter.EXT_MIME_TYPES).find(
            ([, mime]) => mime === blob.type,
          )?.[0] ?? '.png'

        return this.saveImageFile(blob, `pasted${ext}`)
      }

      return ''
    } catch {
      return ''
    }
  }
}

/** FileReader 读 Blob 为 data URL。 */
export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('blob read failed'))
    reader.readAsDataURL(blob)
  })
}

/**
 * 大段粘贴的落盘文件名，镜像桌面 composer-paste.ts 的
 * `pasted_content_<时间戳>_<随机>.txt`（时间戳 ISO → 文件系统安全字符）。
 */
function pastedTextFileName(): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[:.]/g, '-')
    .replace('T', '_')
    .replace('Z', '')
  const random = Math.random().toString(16).slice(2, 8).padEnd(6, '0')

  return `pasted_content_${stamp}_${random}.txt`
}

/**
 * 虚拟路径里的文件名消毒：去掉路径分隔符与危险字符（嵌进虚拟路径要可被
 *  pathLabel 当 basename 解析，且 OPFS 文件名不能含 '/' 或 NUL）。
 */
function sanitizeBlobName(name: string): string {
  return (
    name
      // 有意匹配控制字符（OPFS/虚拟路径不允许出现），no-control-regex 豁免
      // eslint-disable-next-line no-control-regex
      .replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_')
      .replace(/^\.+$/, 'file')
      .slice(0, 200) || 'file'
  )
}

/** Browser-only paths must never fall through to the gateway's filesystem. */
export function isBrowserBlobPath(path: string): boolean {
  return /^web-blob:/i.test(path)
}

interface BatteryLike {
  charging: boolean
  addEventListener: (type: string, listener: () => void) => void
  removeEventListener: (type: string, listener: () => void) => void
}

type BatteryNavigator = Navigator & { getBattery?: () => Promise<BatteryLike> }
