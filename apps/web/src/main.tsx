/**
 * Hermes Web entry (M1).
 *
 * The web app is the vendored desktop renderer, running in a browser:
 *   - install the WebCapabilityAdapter on window.hermesDesktop
 *     (apps/web/src/bridge — three implementation classes), then
 *   - start the vendored renderer through its boot entry.
 *
 * Order matters: the bridge must exist before the renderer's module graph
 * evaluates, because boot-side stores read window.hermesDesktop at module
 * scope. Load the entry only after both installers have run.
 */
import { installContextMenuInterceptor } from './context-menu-interceptor'
import { installWebBridge } from './bridge/adapter'

// 浏览器兼容兜底（Promise.withResolvers 等），必须先于 vendor 渲染树求值。
import './polyfills'

// Web 响应式覆盖层（移动端状态栏等；独立于 vendor 渲染树，见 web.css 头注）。
import './web.css'

// 右键拦截：必须在渲染层 AppContextMenu 的 useEffect 捕获监听器之前注册
// （本语句在模块求值期同步执行，早于任何 React effect；vendor 的捕获监听器
// 因此在其后）。否则浏览器原生菜单会叠在 Hermes 自绘菜单上、文本框被抢焦点。
// 语义见 context-menu-interceptor.ts 头注。
installContextMenuInterceptor()

installWebBridge()

void import('../../../vendor/hermes-desktop/src/entry')
