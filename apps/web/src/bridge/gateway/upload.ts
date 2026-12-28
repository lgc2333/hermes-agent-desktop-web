import type { HermesApiRequest, HermesLocalFileUploadRequest } from '@/global'

import { blobToDataUrl } from '../browser'
import { loadRegistry, unknownConnectionIdError } from '../registry'
import {
  apiError,
  fetchGatewayResponse,
  gatewayBaseUrl,
  normalizeTargetUrl,
  proxyFetch,
} from './rest'

const IMAGE_UPLOAD = '/api/chat/image-upload'
const MEDIA_UPLOAD = '/api/chat/media-upload'
// v1.1.2 hermes_cli/web_upload_limit.py: the empty form never stages a file.
const EMPTY_FORM_DETAIL = 'Upload needs one file part'

export function isChatUploadPath(
  path: string,
): path is HermesLocalFileUploadRequest['path'] {
  return path === IMAGE_UPLOAD || path === MEDIA_UPLOAD
}

function pinChatUpload({
  connectionId,
  path,
  profile,
}: Pick<HermesApiRequest, 'connectionId' | 'path' | 'profile'>) {
  if (!isChatUploadPath(path)) {
    throw new Error('Local files can only be uploaded to a chat.')
  }

  const registry = loadRegistry()
  const explicitId = connectionId?.trim()
  const id = explicitId || registry.primary
  // Unlike webApi's legacy lookup, uploads must not synthesize "local" or
  // fall back to another row if an explicitly named connection is gone.
  const conn = registry.connections.find((row) => row.id === id)
  if (!conn?.url) throw unknownConnectionIdError(id)
  const target = normalizeTargetUrl(conn.url)
  const scopedProfile = profile?.trim()
  const query = scopedProfile ? `?profile=${encodeURIComponent(scopedProfile)}` : ''
  const url = `${gatewayBaseUrl()}${path}${query}`

  return (body: FormData | string, signal?: AbortSignal) => {
    const current = loadRegistry()
    const row = current.connections.find((candidate) => candidate.id === id)
    if (
      (!explicitId && current.primary !== id) ||
      !row ||
      normalizeTargetUrl(row.url) !== target ||
      row.authMode !== conn.authMode ||
      row.token !== conn.token
    ) {
      throw new Error('Submission destination changed; retry from the original session')
    }

    return proxyFetch(url, {
      method: 'POST',
      // The proxy returns upstream redirects. Never let a 307/308 replay bytes.
      redirect: 'error',
      signal,
      body,
      headers: {
        ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...(conn.authMode === 'oauth' ? {} : { 'X-Hermes-Session-Token': conn.token }),
        'X-Hermes-Target': target,
      },
    })
  }
}

async function readUploadResponse<T>(response: Response, path: string): Promise<T> {
  if (!response.ok) {
    throw apiError(response.status, path, await response.text().catch(() => ''))
  }
  return (await response.json()) as T
}

/** Preserve the upstream data_url path for images the renderer already has in hand. */
export async function postChatUploadJson<T>(request: HermesApiRequest): Promise<T> {
  const send = pinChatUpload(request)
  const signal = request.timeoutMs ? AbortSignal.timeout(request.timeoutMs) : undefined
  return readUploadResponse<T>(
    await send(JSON.stringify(request.body), signal),
    request.path,
  )
}

/** Stage a browser attachment or re-stage a file on its named gateway. */
export async function uploadLocalFile<T>(
  { filePath, filename, path, connectionId, profile }: HermesLocalFileUploadRequest,
  readAttachmentBlob: (filePath: string) => Promise<Blob | null>,
): Promise<T> {
  const send = pinChatUpload({ connectionId, path, profile })
  // The gateway file tree supplies absolute paths, not browser blob handles.
  // Start the read before yielding and recheck the same owner before POSTing.
  if (connectionId?.trim() && /^(?:\/(?!\/)|[a-z]:[\\/])/i.test(filePath)) {
    const scope = profile?.trim()
      ? `&profile=${encodeURIComponent(profile.trim())}`
      : ''
    const readPath = `/api/fs/read-data-url?path=${encodeURIComponent(filePath)}${scope}`
    const response = await fetchGatewayResponse(readPath, connectionId, {
      redirect: 'error',
    })
    const result = await readUploadResponse<string | { dataUrl?: string }>(
      response,
      readPath,
    )
    const data_url = typeof result === 'string' ? result : result.dataUrl
    if (!data_url) throw new Error('Could not read the gateway attachment.')
    return readUploadResponse<T>(
      await send(JSON.stringify({ data_url, filename })),
      path,
    )
  }
  const blob = await readAttachmentBlob(filePath)
  if (!blob)
    throw new Error('Could not read the browser attachment; select the file again.')

  // Match the gateway's decoded caps before a JSON fallback allocates base64.
  const capMiB = path === IMAGE_UPLOAD ? 25 : 64
  if (blob.size > capMiB * 1024 * 1024) {
    throw apiError(
      413,
      path,
      JSON.stringify({ detail: `File is too large; cap is ${capMiB} MiB` }),
    )
  }

  // v1.1.1 takes only JSON. Probe before sending bytes, then pass the File/Blob
  // straight to FormData on capable gateways (no ArrayBuffer or base64 copy).
  const probe = await send(new FormData())
  const detail =
    probe.status === 400
      ? ((await probe
          .clone()
          .json()
          .catch(() => null)) as { detail?: unknown } | null)
      : null
  const legacyEncoding = (status: number) => status === 415 || status === 422
  if (probe.status === 400 && detail?.detail === EMPTY_FORM_DETAIL) {
    const form = new FormData()
    form.append('file', blob, filename)
    const response = await send(form)
    if (!legacyEncoding(response.status)) return readUploadResponse<T>(response, path)
  } else if (!legacyEncoding(probe.status)) {
    if (probe.ok) throw new Error('Unexpected response to empty chat upload')
    return readUploadResponse<T>(probe, path)
  }

  // Never ask the renderer to resolve the destination again after reading bytes.
  const data_url = await blobToDataUrl(blob)
  return readUploadResponse<T>(await send(JSON.stringify({ data_url, filename })), path)
}
