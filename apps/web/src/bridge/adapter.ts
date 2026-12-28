/**
 * WebCapabilityAdapter — 组装三类桥实现并安装 window.hermesDesktop。
 *
 * 三类（PLAN §3 / handoff §3）：
 *   1. browser.ts   —— 浏览器原生等价（剪贴板 / openExternal / 通知 / …）
 *   2. gateway.ts   —— 走代理 RPC（连接注册表 / api() REST 转发 / boot 面 /
 *                      连接设置面）
 *   3. denied.ts    —— 拒绝类空实现（voice / 终端 / 文件 / 窗口 / git /
 *                      preview / pet / hud / …）
 *
 * 安装顺序：必须在渲染层模块图求值前完成（main.tsx 的 ESM import 顺序保证），
 * 因为 boot 侧 store 在模块作用域就读 window.hermesDesktop。
 */

import type {
  BackendExit,
  HermesApiRequest,
  HermesLocalFileUploadRequest,
  HermesWindowState,
  DesktopBootProgress,
} from '@/global'

import { browserNotificationsAllowed } from '@/lib/browser-notifications'
import { BrowserAdapter, isBrowserBlobPath } from './browser'
import type { AttachmentBlobStore } from './blob-store'
import { DeniedAdapter } from './denied'
import { GatewayAdapter } from './gateway'
import type { WebBridgeOptions } from './gateway'
import { createWebPreviewWatch } from './gateway/preview-watch'
import { createWebUiPreferences } from './gateway/ui-preferences'
import { isChatUploadPath, postChatUploadJson, uploadLocalFile } from './gateway/upload'
import { relayOwnerId } from './relay-owner'

type Bridge = Window['hermesDesktop']

export function buildWebBridge(
  options: WebBridgeOptions = {},
  blobStore?: AttachmentBlobStore,
): Bridge {
  const gateway = new GatewayAdapter(options)

  // ADR-0020：附件字节存储默认 OPFS；测试注入 MemoryBlobStore（jsdom 无 OPFS）。
  const browser = new BrowserAdapter(blobStore)
  const denied = new DeniedAdapter()
  const previewWatch = createWebPreviewWatch()

  /**
   * 文件 → data-url 的组合链路（浏览器虚拟路径只读浏览器，其余走 gateway）。
   * `readFileDataUrl`（预览）与 `readFileDataUrlForAttach`（附件）共用同一条：
   * 桌面端 attach 另有更高上限，Web 侧上限由 gateway 常量决定（files.py：
   * 预览 512KiB / 源 64MiB），桥侧无差异（ADR-0027）。
   */
  const readFileDataUrl = async (path: string) =>
    isBrowserBlobPath(path)
      ? browser.readFileDataUrl(path)
      : gateway.readFileDataUrl(path)

  const bridge: Bridge = {
    // ── 连接面（类 2）──────────────────────────────────────────────────────
    getConnection: () => gateway.getConnection(),
    getConnectionTarget: () => gateway.getConnectionTarget(),
    // 上游可选面（A 组）：registry-scoped 拨号 / WS URL。
    getConnectionFor: (payload) => gateway.getConnectionFor(payload),
    getGatewayWsUrlFor: (payload) => gateway.getGatewayWsUrlFor(payload),
    revalidateConnection: () => gateway.revalidateConnection(),
    getGatewayWsUrl: () => gateway.getGatewayWsUrl(),

    // ── REST（类 2）────────────────────────────────────────────────────────
    api: <T>(request: HermesApiRequest) =>
      // The renderer can bypass uploadLocalFile when it already has a data URL.
      !options.api &&
      request.method?.toUpperCase() === 'POST' &&
      isChatUploadPath(request.path) &&
      request.body !== undefined &&
      !request.upload &&
      request.expectedTransferUrl === undefined &&
      request.expectedTransferSource === undefined
        ? postChatUploadJson<T>(request)
        : gateway.api<T>(request),
    // 上游 2026-11-03 新增可选面：本机 UI 偏好共享存储（主题/键位等）。浏览器
    // 等价 = gateway 的 /api/ui-preferences 经代理读写，见 ui-preferences.ts。
    uiPreferences: createWebUiPreferences(),

    // ── boot 面（类 2）─────────────────────────────────────────────────────
    getBootProgress: () => gateway.getBootProgress(),
    onBootProgress: (cb: (payload: DesktopBootProgress) => void) =>
      gateway.onBootProgress(cb),
    onBackendExit: (cb: (payload: BackendExit) => void) => gateway.onBackendExit(cb),
    onConnectionApplied: (cb) => gateway.onConnectionApplied(cb),
    onPowerResume: (cb) => gateway.onPowerResume(cb),
    onWindowStateChanged: (cb: (payload: HermesWindowState) => void) =>
      gateway.onWindowStateChanged(cb),

    // ── 连接设置面（类 2）──────────────────────────────────────────────────
    getConnectionConfig: () => gateway.getConnectionConfig(),
    saveConnectionConfig: (payload) => gateway.saveConnectionConfig(payload),
    applyConnectionConfig: (payload) => gateway.applyConnectionConfig(payload),
    testConnectionConfig: (payload) => gateway.testConnectionConfig(payload),
    probeConnectionConfig: (url) => gateway.probeConnectionConfig(url),
    oauthLoginConnectionConfig: (url) => gateway.oauthLoginConnectionConfig(url),
    oauthPasteConnectionConfig: (url, pasted) =>
      gateway.oauthPasteConnectionConfig(url, pasted),
    oauthLogoutConnectionConfig: (url) => gateway.oauthLogoutConnectionConfig(url),
    onRemoteLogout: (cb) => gateway.onRemoteLogout(cb),
    getSecretStorageEncryption: async () => ({ on: false }),
    setSecretStorageEncryption: async () => ({ on: false }),
    passwordLoginConnectionConfig: (url, provider, username, password) =>
      gateway.passwordLoginConnectionConfig(url, provider, username, password),
    connections: {
      list: () => gateway.connectionsList(),
      save: (payload) => gateway.connectionsSave(payload),
      remove: (id) => gateway.connectionsRemove(id),
      setPrimary: (id) => gateway.connectionsSetPrimary(id),
      // 上游可选面（C 组）：启动恢复策略 / 最近使用（注册表字段，见 ADR-0027）。
      setLaunchMode: (mode) => gateway.connectionsSetLaunchMode(mode),
      setLastUsed: (id) => gateway.connectionsSetLastUsed(id),
      test: (id) => gateway.connectionsTest(id),
      // 上游 sync 2026-08-27：注册表变更推送。浏览器等价实现（localStorage 注册表
      // + 桥内广播）；updateManaged / updateAll 为桌面主进程专有更新通道，Web 不提供。
      onChanged: (cb) => gateway.onConnectionsChanged(cb),
    },
    sshConfigHosts: () => gateway.sshConfigHosts(),
    sshResolveHost: (host) => gateway.sshResolveHost(host),
    cloud: {
      status: () => gateway.cloudStatus(),
      login: async () => ({ ...(await gateway.cloudStatus()), ok: false }),
      cancelLogin: async () => ({ cancelled: false }),
      loginUrl: async () => ({ url: null }),
      logout: async () => ({ ...(await gateway.cloudStatus()), ok: false }),
      discover: async () => ({ agents: [] }),
      agentSignIn: async () => ({ baseUrl: '', connected: false }),
    },
    profile: {
      downloadArchive: (name, options) => gateway.downloadProfileArchive(name, options),
      getDefault: () => gateway.getDefaultProfile(),
      setDefault: (route) => gateway.setDefaultProfile(route),
      onDefaultChanged: (cb) => gateway.onDefaultProfileChanged(cb),
      get: () => gateway.getProfile(),
      remember: (name) => gateway.rememberProfile(name),
      set: (name) => gateway.setProfile(name),
    },

    // ── 版本 / bootstrap（类 2）────────────────────────────────────────────
    getVersion: () => gateway.getVersion(),
    // A 组：首启 UI 语言推断读 locale（浏览器等价：navigator.language）。
    getMachineProfile: () => browser.getMachineProfile(),
    getRemoteDisplayReason: () => gateway.getRemoteDisplayReason(),
    getBootstrapState: () => gateway.getBootstrapState(),
    onBootstrapEvent: (cb) => gateway.onBootstrapEvent(cb),
    continueBootstrapLocal: () => denied.continueBootstrapLocal(),
    resetBootstrap: () => denied.resetBootstrap(),
    repairBootstrap: () => denied.repairBootstrap(),
    cancelBootstrap: () => denied.cancelBootstrap(),
    // 上游 2026-10-08 新增（拒绝类）：本地安装被 update-hold 阻塞时的阻塞屏
    // 动作 + pm/venv 操作回执，均为 Electron 主进程 + 本地安装概念。
    updateHold: denied.updateHold,
    getSyncStatus: () => denied.getSyncStatus(),
    // A 组：设置→模型「重启后端」= gateway POST /api/gateway/restart；
    // 「This device」探测恒「无需安装」（Web 无本地后端可装）。
    recycleBackend: (profile) => gateway.recycleBackend(profile),
    probeLocalBackend: () => gateway.probeLocalBackend(),

    // ── 浏览器等价（类 1）──────────────────────────────────────────────────
    readClipboard: () => browser.readClipboard(),
    writeClipboard: (text) => browser.writeClipboard(text),
    openExternal: (url) => browser.openExternal(url),
    openPreviewInBrowser: (url) => browser.openPreviewInBrowser(url),
    // C 组：弹窗被拦时广播（桌面 shell.openExternal 失败事件的浏览器等价）。
    onExternalOpenFailed: (cb) => browser.onExternalOpenFailed(cb),
    // C 组：YouTube 嵌入包装页 origin（渲染层在 http origin 下短路不调用）。
    getEmbedHostOrigin: () => browser.getEmbedHostOrigin(),
    fetchLinkTitle: (url) => browser.fetchLinkTitle(url),
    notify: (payload) => browser.notify(payload),
    notifySupported: async () => browserNotificationsAllowed(),
    // C 组：通知点击 → 渲染层跳转（浏览器只有点击语义，见 browser.ts）。
    onNotificationActivate: (callback) => browser.onNotificationActivate(callback),
    selectPaths: (options) => browser.selectPaths(options),

    getPathForFile: () => browser.getPathForFile(),
    zoom: {
      get: () => browser.getZoom(),
      setPercent: (percent) => browser.setZoomPercent(percent),
      onChanged: (cb) => browser.onZoomChanged(cb),
    },
    reportRendererError: (report) => browser.reportRendererError(report),
    // C 组：渲染层 logLine 写入内存环形缓冲，getRecentLogs 同源读回。
    logLine: (line) => browser.logLine(line),
    revealLogs: () => denied.revealLogs(),
    getRecentLogs: async () => browser.getRecentLogs(),

    // ── fs / git REST 面（类 2，ADR-0010：remote 模式有后端端点）────────────
    readDir: (path) => gateway.readDir(path),
    readFileText: (path, options) => gateway.readFileText(path, options),
    writeTextFile: (path, content) => gateway.writeTextFile(path, content),
    // 虚拟 blob 路径（web-blob://，ADR-0020）只读浏览器存储（File 引用 /
    // OPFS）；其余走 gateway REST。
    readFileDataUrl,
    // C 组：attach 专用读 —— 与 readFileDataUrl 同一条组合链路（见上），
    // 渲染层本就有 `?? readFileDataUrl` 回落，这里把可选面补齐。
    readFileDataUrlForAttach: readFileDataUrl,
    // 类 2：只把浏览器选定的附件上传到所属网关的聊天暂存路由。
    uploadLocalFile: <T>(request: HermesLocalFileUploadRequest) =>
      uploadLocalFile<T>(request, (path) => browser.readAttachmentBlob(path)),
    saveGatewayFile: (payload) => gateway.saveGatewayFile(payload),
    // 上游可选面 saveTextFileAs（`/save` 命令的落盘腿）：桌面是保存对话框 +
    // 主进程写盘；浏览器等价 = Blob 下载（落盘位置由浏览器决定，返回文件名）。
    saveTextFileAs: (request) => gateway.saveTextFileAs(request),
    saveImageFile: (blob, name) => browser.saveImageFile(blob, name),
    releaseBlobFile: (path) => browser.releaseBlobFile(path),
    gitRoot: (path) => gateway.gitRoot(path),
    git: gateway.git,

    // ── 拒绝面空实现（类 3）────────────────────────────────────────────────
    // openSessionWindow / openWindow / openBrowserWindow 走浏览器新 tab 实现
    // （web 多窗口 = 同源新 tab）。
    openSessionWindow: (sessionId, opts) => browser.openSessionWindow(sessionId, opts),
    openSessionInTerminal: (sessionId, opts) =>
      denied.openSessionInTerminal(sessionId, opts),
    openWindow: (options) => browser.openWindow(options),
    openBrowserWindow: (tabId) => browser.openBrowserWindow(tabId),
    onBrowserPopoutClosed: (cb) => browser.onBrowserPopoutClosed(cb),
    claimAmbientCue: (key) => denied.claimAmbientCue(key),
    windowControls: {
      custom: false,
      minimize: () => undefined,
      toggleMaximize: () => undefined,
      close: () => undefined,
    },
    wakeIndicator: denied.wakeIndicator,
    petOverlay: denied.petOverlay,
    hud: denied.hud,
    quickEntry: denied.quickEntry,
    // 上游 2026-08-31 新增：MCP OAuth 对远程后端的本机 loopback 回调监听。
    // 浏览器不能 bind TCP 端口、gateway REST 无等价端点 → 类 3 拒绝面；渲染层
    // mcp-setup.tsx 对 listen() 抛错已有 legacy gateway 监听回退。
    mcpOauth: denied.mcpOauth,
    // ADR-0022：语音放行——requestMicrophoneAccess 从 denied 切到浏览器等价
    // （getUserMedia 原生处理权限）；denied.ts 保留拒绝实现便于隔离测试。
    requestMicrophoneAccess: () => browser.requestMicrophoneAccess(),
    // ADR-0022：媒体播放入口——Web 桥返回同源代理流 URL（/api/proxy/media-stream）。
    getGatewayFileStreamUrl: (payload) => gateway.getGatewayFileStreamUrl(payload),
    saveImageFromUrl: (url) => browser.saveImageFromUrl(url),
    saveImageBuffer: (data, ext) => browser.saveImageBuffer(data, ext),
    saveClipboardImage: () => browser.saveClipboardImage(),
    // A 组：图片右键「复制图片」（此前是死菜单项）——浏览器侧记最近一次
    // contextmenu 手势的图片再写剪贴板（同源可行，见 browser.ts + ADR-0027）。
    contextMenuCopyImage: () => browser.contextMenuCopyImage(),
    // 上游 2026-09-12 新增**必填** savePastedText：大段粘贴 → `.txt` 附件。
    // 浏览器等价实现（文本落 OPFS + 虚拟路径，见 browser.ts）。
    savePastedText: (text) => browser.savePastedText(text),
    // ADR-0020 附件字节存储：File 引用 / OPFS 落盘（见 browser.ts）。
    normalizePreviewTarget: (target) => denied.normalizePreviewTarget(target),
    ...previewWatch,
    revealPath: (path) => denied.revealPath(path),
    openDir: (path) => denied.openDir(path),
    desktopPluginsRoot: () => denied.desktopPluginsRoot(),
    // A 组：插件仓库探测（降级实现，见 gateway/plugin-probe.ts + ADR-0027）。
    // 提供它才让「插件安装」弹窗脱离 phase='error' 死路：agent 半由 gateway
    // `plugins.manage install` 真装，desktop 半在 Web 恒不可装（恒报
    // desktop:false → 弹窗不渲染 desktop 勾选）。
    probePluginRepo: (payload) => gateway.probePluginRepo(payload),
    // 上游 2026-09-12：`agentPluginsRoot?` 删除，代之以可选
    // `reconcileDesktopPlugins?`（把统一包里的 desktop 半重拷到 app 级 root，
    // Electron 主进程文件操作）。Web 无桌面主进程/插件 root，无浏览器等价
    // → 不实现（vendor 侧全部 optional-chain，缺省即跳过）。
    renamePath: (path, newName) => denied.renamePath(path, newName),
    // trashPath 摘除（global.d.ts 可选）：浏览器无回收站语义，渲染层
    // desktop-fs.trashDesktopPath 已有 !desktop.trashPath 兜底抛错。
    terminal: denied.terminal,
    sanitizeWorkspaceCwd: (cwd) => denied.sanitizeWorkspaceCwd(cwd),
    settings: denied.settings,
    updates: denied.updates,
    uninstall: denied.uninstall,
    // ADR-0021：主题供应商从 denied 空实现切到浏览器直连（官方接口 CORS
    // 放行 *，无代理、无凭证）。denied.ts 仍保留拒绝实现便于隔离测试。
    themes: browser.themes,
    findInPage: (query) => denied.findInPage(query),
    stopFindInPage: () => denied.stopFindInPage(),
    // denied 的 on* 订阅成员是 0 参 noopUnsub；直接透传（少参数函数可赋值给
    // 带参签名），避免包一层再把回调吞掉。
    onFoundInPage: denied.onFoundInPage,
    onOpenFindBarRequested: denied.onOpenFindBarRequested,
    onClosePreviewRequested: denied.onClosePreviewRequested,
    onOpenFolderRequested: denied.onOpenFolderRequested,
    onOpenUpdatesRequested: denied.onOpenUpdatesRequested,
    onDeepLink: denied.onDeepLink,
    signalDeepLinkReady: () => denied.signalDeepLinkReady(),
    onFocusSession: denied.onFocusSession,
    onNotificationAction: denied.onNotificationAction,
    getOnBattery: () => browser.getOnBattery(),
    onBatteryChanged: browser.onBatteryChanged,
    setActiveWork: (payload) => denied.setActiveWork(payload),
    setTitleBarTheme: (payload) => denied.setTitleBarTheme(payload),
    setNativeTheme: (mode) => denied.setNativeTheme(mode),
    // Web 无 Electron 原生窗口材质；显式 false，避免 vendor 在非 Electron
    // shell 里按 UA fallback 误开启 glass/translucency UI。
    glassSupported: false,
    translucencySupported: false,
    // C 组：冷启动主题闪值。桌面从本地 display.skin 读；Web 的主题偏好本就在
    // localStorage 同步读取（themes/backend-sync.ts:52 的 readJson）→ 恒 null
    // 即正确语义，这里显式给出，避免「未实现」与「已实现且为 null」在审计里混淆。
    localSkin: null,
    setTranslucency: (payload) => denied.setTranslucency(payload),
    setKeepAwake: (on) => denied.setKeepAwake(on),
    setPreviewShortcutActive: (active) => denied.setPreviewShortcutActive(active),
    setActiveConnectionRoute: () => undefined,
    // main 新增桥面：桌面插件 profile 路由表（跨联合注册表免凭证路由）。Web 无
    // 桌面主进程/插件层，恒返回空表（类 3 空实现）。
    getProfileRoutes: async () => [],
    relayOwnerId,
    // A 组：联合 agent 花名册（Bot Mode / capabilities scope-selector / profile
    // rail 的跨连接行）——逐条注册连接枚举 /api/profiles 后拍平，见 roster.ts。
    getAgentRoster: () => gateway.getAgentRoster(),
    readWindowBelow: async () => null,
  }

  return bridge
}

/** 安装桥到 window.hermesDesktop（必须在渲染树挂载前执行）。返回桥实例。 */
export function installWebBridge(
  options: WebBridgeOptions = {},
  blobStore?: AttachmentBlobStore,
): Bridge {
  const bridge = buildWebBridge(options, blobStore)
  window.hermesDesktop = bridge

  return bridge
}
