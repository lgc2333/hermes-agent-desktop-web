import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getPrimaryConnection,
  removeConnection,
  setPrimaryConnection,
  upsertConnection,
} from '../registry'
import { uploadLocalFile } from './upload'

const owner = 'attachment-owner'
const target = 'https://owner.example/hermes'
const request = {
  connectionId: owner,
  profile: 'agent & review',
  filePath: 'web-blob://attach/1/clip.wav',
  filename: 'clip.wav',
  path: '/api/chat/media-upload' as const,
}
const stored = { path: '/staged/clip.wav', mime_type: 'audio/wav' }

function supported() {
  return Response.json({ detail: 'Upload needs one file part' }, { status: 400 })
}

function readBlob() {
  return vi.fn(async () => new File(['original'], 'clip.wav', { type: 'audio/wav' }))
}

describe('web local file upload transport', () => {
  beforeEach(() => {
    window.localStorage.clear()
    upsertConnection({ ...getPrimaryConnection(), id: owner, url: target })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([422, 415])(
    'uses data_url on the same gateway and profile after probe HTTP %s',
    async (status) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ detail: 'JSON expected' }, { status }))
        .mockResolvedValueOnce(Response.json(stored))
      vi.stubGlobal('fetch', fetchMock)
      await expect(uploadLocalFile(request, readBlob())).resolves.toEqual(stored)

      expect(fetchMock).toHaveBeenCalledTimes(2)
      const [url, init] = fetchMock.mock.calls[1]
      expect(url).toBe(
        `${window.location.origin}/api/chat/media-upload?profile=agent%20%26%20review`,
      )
      expect(init).toMatchObject({
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-Hermes-Target': target },
        body: JSON.stringify({
          data_url: 'data:audio/wav;base64,b3JpZ2luYWw=',
          filename: 'clip.wav',
        }),
      })
    },
  )

  it('uses data_url when the real multipart receives a compatibility refusal', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(supported())
      .mockResolvedValueOnce(
        Response.json({ detail: 'JSON expected' }, { status: 422 }),
      )
      .mockResolvedValueOnce(Response.json(stored))
    vi.stubGlobal('fetch', fetchMock)
    await expect(uploadLocalFile(request, readBlob())).resolves.toEqual(stored)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect((fetchMock.mock.calls[1][1]?.body as FormData).has('file')).toBe(true)
    expect(fetchMock.mock.calls[2][1]?.headers).toMatchObject({
      'X-Hermes-Target': target,
      'Content-Type': 'application/json',
    })
  })

  it.each([400, 401, 403, 404, 413, 502])(
    'does not send bytes after probe HTTP %s',
    async (status) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          Response.json({ detail: 'not the capability marker' }, { status }),
        )
      vi.stubGlobal('fetch', fetchMock)
      await expect(uploadLocalFile(request, readBlob())).rejects.toThrow(String(status))
      expect(fetchMock).toHaveBeenCalledTimes(1)
    },
  )

  it('does not retry a multipart file rejected as too large', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(supported())
      .mockResolvedValueOnce(Response.json({ detail: 'Too large' }, { status: 413 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(uploadLocalFile(request, readBlob())).rejects.toThrow('413')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('restages a gateway file only on its explicit owner and profile', async () => {
    const dataUrl = 'data:audio/wav;base64,YQ=='
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ dataUrl }))
      .mockResolvedValueOnce(Response.json(stored))
    vi.stubGlobal('fetch', fetchMock)
    const read = vi.fn().mockResolvedValue(null)
    await expect(
      uploadLocalFile({ ...request, filePath: '/repo/a b.wav' }, read),
    ).resolves.toEqual(stored)
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${window.location.origin}/api/fs/read-data-url?path=%2Frepo%2Fa%20b.wav&profile=agent%20%26%20review`,
    )
    for (const [, init] of fetchMock.mock.calls) {
      expect(init).toMatchObject({
        redirect: 'error',
        headers: { 'X-Hermes-Target': target },
      })
    }
    expect(fetchMock.mock.calls[1][1]?.body).toBe(
      JSON.stringify({ data_url: dataUrl, filename: request.filename }),
    )
  })

  it('never transfers a gateway file to a replacement owner', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      upsertConnection({
        ...getPrimaryConnection(),
        id: owner,
        url: 'https://replacement.example',
      })
      return Response.json({ dataUrl: 'data:audio/wav;base64,YQ==' })
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      uploadLocalFile({ ...request, filePath: '/repo/a.wav' }, async () => null),
    ).rejects.toThrow(/destination changed/i)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects unapproved routes and missing owners before reading a blob', async () => {
    const fetchMock = vi.fn()
    const read = readBlob()
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      uploadLocalFile(
        { ...request, path: '/api/chat/image-upload?profile=other' as never },
        read,
      ),
    ).rejects.toThrow(/only be uploaded to a chat/i)
    await expect(
      uploadLocalFile({ ...request, connectionId: 'removed' }, read),
    ).rejects.toThrow('No connection with id')
    expect(read).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not fall through when the ambient primary changes during a blob read', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const read = async () => {
      setPrimaryConnection(owner)
      return new Blob(['original'])
    }
    await expect(
      uploadLocalFile({ ...request, connectionId: undefined }, read),
    ).rejects.toThrow(/destination changed/i)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not send the file when its owner disappears during the empty probe', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      removeConnection(owner)
      return supported()
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(uploadLocalFile(request, readBlob())).rejects.toThrow(
      /destination changed/i,
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not send fallback data_url to an edited owner after the probe', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      upsertConnection({
        ...getPrimaryConnection(),
        id: owner,
        url: 'https://replacement.example',
      })
      return Response.json({ detail: 'JSON expected' }, { status: 422 })
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(uploadLocalFile(request, readBlob())).rejects.toThrow(
      /destination changed/i,
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
