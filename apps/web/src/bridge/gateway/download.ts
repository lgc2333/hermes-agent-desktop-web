/**
 * Gateway file download（ADR-0025）：把 Target 上的单个 gateway 文件交给
 * 浏览器下载管理器。不同于 Electron save dialog，Web 不能知道用户本机路径。
 */

import { UnsupportedProfileExportRouteError } from '@/lib/browser-profile'
import { BrowserApiError } from '@/lib/browser-transport'
import { readProfilePreference } from '../registry'

import { apiError, fetchGatewayResponse } from './rest'

export interface SaveGatewayFilePayload {
  connectionId?: null | string
  downloadPath?: string
  path: string
  profile?: null | string
  suggestedName?: string
}

export interface SaveGatewayFileResult {
  canceled?: boolean
  path?: string
  saved: boolean
}

/** 渲染层传给桌面 saveTextFileAs 的请求形状（vendor global.d.ts）。 */
export interface SaveTextFileAsRequest {
  content: string
  defaultPath?: string
  filters?: Array<{ extensions: string[]; name: string }>
  title?: string
}

function gatewayFilePath(rawPath: unknown): string {
  const value = String(rawPath || '').trim()

  if (!value) {
    return ''
  }

  if (!/^file:/i.test(value)) {
    return value
  }

  try {
    return decodeURIComponent(new URL(value).pathname)
  } catch {
    return value.replace(/^file:\/\//i, '')
  }
}

function basename(path: string): string {
  const clean = path.replace(/[\\/]+$/, '')
  const name = clean.split(/[\\/]/).pop() ?? ''

  return name || ''
}

function filenameFromContentDisposition(value: unknown): string {
  const text = String(value || '')
  const encoded = text.match(/filename\*=(?:UTF-8'')?([^;]+)/i)?.[1]
  const plain = text.match(/filename="?([^";]+)"?/i)?.[1]
  const raw = encoded || plain || ''

  if (!raw) {
    return ''
  }

  try {
    return basename(decodeURIComponent(raw.trim()))
  } catch {
    return basename(raw.trim())
  }
}

function dataUrlToBlob(dataUrl: string): Blob {
  const match = /^data:([^,]*),([\s\S]*)$/.exec(String(dataUrl || ''))

  if (!match) {
    throw new Error('Malformed data URL')
  }

  const meta = match[1] || ''
  const payload = match[2] || ''
  const mime = meta.split(';')[0] || 'application/octet-stream'

  if (/;base64/i.test(meta)) {
    const binary = atob(payload)
    const bytes = new Uint8Array(binary.length)

    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }

    return new Blob([bytes], { type: mime })
  }

  return new Blob([decodeURIComponent(payload)], { type: mime })
}

function gatewayFsPath(
  route: 'download' | 'read-data-url',
  filePath: string,
  profile?: null | string,
): string {
  const params = new URLSearchParams({ path: filePath })
  const scopedProfile = String(profile || '').trim()

  if (scopedProfile) {
    params.set('profile', scopedProfile)
  }

  return `/api/fs/${route}?${params.toString()}`
}

/** Port of electron/gateway-file-download.ts:explicitDownloadPath; never fetch arbitrary routes. */
function explicitDownloadPath(raw: string, profile?: null | string): string {
  const parsed = new URL(raw, 'http://hermes.local')

  if (
    parsed.origin !== 'http://hermes.local' ||
    parsed.pathname !== '/api/ops/backup/download' ||
    [...parsed.searchParams.keys()].some((key) => key !== 'archive') ||
    !parsed.searchParams.get('archive')
  ) {
    throw new Error('Unsupported gateway download route')
  }

  if (profile) {
    parsed.searchParams.set('profile', profile)
  }

  return `${parsed.pathname}${parsed.search}`
}

async function responseError(res: Response, path: string): Promise<Error> {
  const body = await res.text().catch(() => '')

  return apiError(res.status, path, body)
}

function downloadBlob(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob)
  const link = document.createElement('a')

  link.href = href
  link.download = filename
  link.rel = 'noopener noreferrer'
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(href), 30_000)
}

function textBlobType(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() ?? ''

  if (ext === 'json') {
    return 'application/json'
  }

  return ext === 'md' ? 'text/markdown' : 'text/plain'
}

export class GatewayFileDownloader {
  async downloadProfileArchive(
    name: string,
    options?: { connectionId?: null | string; extraFiles?: Record<string, string> },
  ): Promise<{ filename: string }> {
    const path = `/api/profiles/${encodeURIComponent(name)}/export/download`
    const res = await fetchGatewayResponse(path, options?.connectionId, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extra_files: options?.extraFiles ?? {} }),
    })
    if (!res.ok) {
      throw new BrowserApiError(res.status, await res.text(), res.statusText)
    }
    if (/^text\/html\b/i.test(res.headers.get('Content-Type') ?? '')) {
      throw new UnsupportedProfileExportRouteError(path)
    }
    const filename =
      filenameFromContentDisposition(res.headers.get('Content-Disposition')) ||
      `${basename(name) || 'profile'}.tar.gz`
    downloadBlob(await res.blob(), filename)
    return { filename }
  }

  /**
   * 桌面 saveTextFileAs = 保存对话框 + 主进程写盘（渲染层 `/save` 用）。浏览器的
   * 等价物只有下载：交给下载管理器，落盘位置由浏览器决定，故返回的 `path` 只是
   * 文件名（渲染层据此渲染「已保存到 …」，与桌面同一句文案）。
   */
  async saveTextFileAs(request: SaveTextFileAsRequest): Promise<SaveGatewayFileResult> {
    const filename =
      basename(String(request.defaultPath || '').trim()) || 'download.txt'

    downloadBlob(
      new Blob([request.content], { type: textBlobType(filename) }),
      filename,
    )

    return { path: filename, saved: true }
  }

  async saveGatewayFile(
    payload: SaveGatewayFilePayload,
  ): Promise<SaveGatewayFileResult> {
    const filePath = gatewayFilePath(payload.path)

    if (!filePath) {
      throw new Error('Missing gateway file path')
    }

    const suggested = basename(String(payload.suggestedName || '').trim())
    const fallbackName = basename(filePath) || suggested || 'download'
    const profile =
      payload.profile === undefined ? readProfilePreference() : payload.profile
    const explicit = Boolean(payload.downloadPath)
    const downloadPath = explicit
      ? explicitDownloadPath(payload.downloadPath!, profile)
      : gatewayFsPath('download', filePath, profile)
    const res = await fetchGatewayResponse(downloadPath, payload.connectionId)

    if (res.status === 404 && !explicit) {
      return this.saveViaDataUrl(
        filePath,
        suggested || fallbackName,
        profile,
        payload.connectionId,
      )
    }

    if (!res.ok) {
      throw await responseError(res, downloadPath)
    }

    const filename =
      filenameFromContentDisposition(res.headers.get('Content-Disposition')) ||
      suggested ||
      fallbackName

    downloadBlob(await res.blob(), filename)

    return { path: filename, saved: true }
  }

  private async saveViaDataUrl(
    filePath: string,
    filename: string,
    profile?: null | string,
    connectionId?: null | string,
  ): Promise<SaveGatewayFileResult> {
    const path = gatewayFsPath('read-data-url', filePath, profile)
    const res = await fetchGatewayResponse(path, connectionId)

    if (!res.ok) {
      throw await responseError(res, path)
    }

    const json = (await res.json().catch(() => null)) as { dataUrl?: string } | null
    const dataUrl = json?.dataUrl

    if (!dataUrl) {
      throw new Error('Gateway returned no file data')
    }

    downloadBlob(dataUrlToBlob(dataUrl), filename)

    return { path: filename, saved: true }
  }
}
