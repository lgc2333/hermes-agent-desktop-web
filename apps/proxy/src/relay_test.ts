/**
 * relay_test.ts — 转发核心单测（deno test）。
 * 集成测试在本文件内起临时本地服务（echo HTTP / echo WS），不依赖外部网络。
 */
import { assertEquals, assertStrictEquals, assertThrows } from '@std/assert'
import {
  mediaStreamUpstreamRequest,
  normalizeTarget,
  parseAllowedTargets,
  relayRest,
  targetAllowed,
  upstreamUrl,
  upstreamWsUrl,
} from './relay.ts'

Deno.test('relayRest: only forwards the selected gateway cookie jar', async () => {
  const upstream = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen: () => {} },
    (req) =>
      Response.json({
        cookie: req.headers.get('cookie'),
        auth: req.headers.get('authorization'),
      }),
  )
  try {
    const target = `http://127.0.0.1:${upstream.addr.port}`
    const req = new Request('http://proxy/api/echo', {
      headers: { cookie: 'hermes_oauth_other=foreign; hermes_pwd_other=private' },
    })
    assertEquals(await (await relayRest(req, target)).json(), {
      cookie: null,
      auth: null,
    })
    assertEquals(await (await relayRest(req, target, { bearer: 'own' })).json(), {
      cookie: null,
      auth: 'Bearer own',
    })
    assertEquals(
      await (await relayRest(req, target, { cookie: 'session=own' })).json(),
      {
        cookie: 'session=own',
        auth: null,
      },
    )
  } finally {
    await upstream.shutdown()
  }
})

Deno.test(
  'relayRest: decoded JSON never carries stale gateway gzip metadata',
  async () => {
    const data = { message: 'session'.repeat(512) }
    const upstream = Deno.serve(
      { hostname: '127.0.0.1', port: 0, onListen: () => {} },
      (req) => {
        const json = Response.json(data)
        if (req.headers.get('accept-encoding') === 'identity') return json
        return new Response(json.body!.pipeThrough(new CompressionStream('gzip')), {
          headers: { 'content-encoding': 'gzip', 'content-type': 'application/json' },
        })
      },
    )
    try {
      const target = `http://127.0.0.1:${upstream.addr.port}`
      const req = new Request('http://proxy/api/status', {
        headers: { 'accept-encoding': 'gzip, deflate, br, zstd' },
      })
      const res = await relayRest(req, target)
      assertEquals(await res.json(), data)
      assertEquals(res.headers.get('content-encoding'), null)
    } finally {
      await upstream.shutdown()
    }
  },
)

Deno.test('relayRest: only same-origin cookie writes reach the dashboard', async () => {
  let calls = 0
  const upstream = Deno.serve(
    { hostname: '127.0.0.1', port: 0, onListen: () => {} },
    (req) => {
      calls++
      return Response.json({
        origin: req.headers.get('origin'),
        forwardedHost: req.headers.get('x-forwarded-host'),
        forwardedProto: req.headers.get('x-forwarded-proto'),
        hasCookie: req.headers.has('cookie'),
      })
    },
  )
  try {
    const dashboard = `http://127.0.0.1:${upstream.addr.port}`
    const target = `${dashboard}/prefix`
    const url = 'http://web.example/api/sessions/owner-backfill'
    const send = (headers: Record<string, string>, method = 'POST') =>
      relayRest(new Request(url, { method, headers }), target, { cookie: 'sid=test' })
    const browser = {
      origin: 'https://web.example',
      'sec-fetch-site': 'same-origin',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'untrusted.example',
    }
    const disallowed: Record<string, string>[] = [
      {},
      { ...browser, origin: 'null' },
      { ...browser, origin: 'https://sibling.example' },
      { ...browser, origin: 'https://web.example:9443' },
      { ...browser, host: 'web.example:80' },
      { ...browser, origin: 'http://web.example' },
      { ...browser, origin: 'https://untrusted.example' },
      { ...browser, 'sec-fetch-site': 'same-site' },
      { ...browser, 'sec-fetch-site': 'cross-site' },
    ]
    for (const headers of disallowed) {
      const refused = await send(headers)
      assertEquals(refused.status, 403)
      await refused.body?.cancel()
    }
    assertEquals(calls, 0)
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      const res = await send(browser, method)
      assertEquals(await res.json(), {
        origin: dashboard,
        forwardedHost: null,
        forwardedProto: null,
        hasCookie: true,
      })
    }
    const direct = await send({ origin: 'http://web.example' })
    assertEquals((await direct.json()).origin, dashboard)
    const forwarded = await send({
      ...browser,
      host: 'web.example:80',
      origin: 'https://web.example:80',
    })
    assertEquals((await forwarded.json()).origin, dashboard)
    const token = await relayRest(
      new Request(url, { method: 'POST', headers: browser }),
      target,
    )
    assertEquals((await token.json()).origin, browser.origin)
  } finally {
    await upstream.shutdown()
  }
})

Deno.test('targetAllowed: empty allowlist allows everything', () => {
  assertEquals(targetAllowed('http://127.0.0.1:5180', []), true)
  assertEquals(targetAllowed('https://gw.example.com', []), true)
})

Deno.test('targetAllowed: exact origin match, port defaults normalized', () => {
  const allowed = ['http://127.0.0.1:5180', 'https://gw.example.com']
  assertEquals(targetAllowed('http://127.0.0.1:5180', allowed), true)
  assertEquals(targetAllowed('http://127.0.0.1:5180/hermes', allowed), true)
  assertEquals(targetAllowed('https://gw.example.com', allowed), true)
  assertEquals(targetAllowed('https://gw.example.com:443', allowed), true)
  assertEquals(targetAllowed('http://gw.example.com', allowed), false) // scheme mismatch
  assertEquals(targetAllowed('https://gw.example.com:8443', allowed), false) // port mismatch
  assertEquals(targetAllowed('http://127.0.0.1:5181', allowed), false)
  assertEquals(targetAllowed('http://other.example.com', allowed), false)
})

Deno.test('targetAllowed: *. wildcard matches subdomains, not apex', () => {
  const allowed = ['https://*.example.com', 'http://*.internal:9119']
  assertEquals(targetAllowed('https://gw.example.com', allowed), true)
  assertEquals(targetAllowed('https://a.b.example.com', allowed), true)
  assertEquals(targetAllowed('https://example.com', allowed), false) // apex excluded
  assertEquals(targetAllowed('http://gw.internal:9119', allowed), true)
  assertEquals(targetAllowed('http://gw.internal', allowed), false) // port mismatch
  assertEquals(targetAllowed('https://gw.internal:9119', allowed), false) // scheme mismatch
})

Deno.test('parseAllowedTargets: splits, trims, ignores empties, validates', () => {
  assertEquals(parseAllowedTargets(undefined), [])
  assertEquals(parseAllowedTargets(''), [])
  assertEquals(parseAllowedTargets('  http://a:1 , http://b:2 , '), [
    'http://a:1',
    'http://b:2',
  ])
  assertEquals(parseAllowedTargets('https://*.example.com'), ['https://*.example.com'])
  assertThrows(() => parseAllowedTargets('http://a:1, ftp://x'), Error, 'must be http')
  assertThrows(() => parseAllowedTargets('not a url'), Error, 'Invalid target URL')
})

Deno.test('normalizeTarget: trims trailing slashes, keeps prefix path', () => {
  assertEquals(normalizeTarget('http://127.0.0.1:9119/'), 'http://127.0.0.1:9119')
  assertEquals(normalizeTarget('http://h:9119/hermes///'), 'http://h:9119/hermes')
  assertEquals(normalizeTarget('https://gw.example.com'), 'https://gw.example.com')
  assertThrows(() => normalizeTarget(''), Error, 'required')
  assertThrows(() => normalizeTarget('ftp://x'), Error, 'must be http')
  assertThrows(() => normalizeTarget('not a url'), Error, 'Invalid target URL')
})

Deno.test('upstreamUrl: target + pathname + search', () => {
  const req = new Request('http://proxy:8787/api/status?limit=5&x=1', { method: 'GET' })
  assertEquals(
    upstreamUrl('http://gw:9119', req),
    'http://gw:9119/api/status?limit=5&x=1',
  )
  const req2 = new Request('http://proxy:8787/api/profiles/sessions/sidebar', {
    method: 'GET',
  })
  assertEquals(
    upstreamUrl('http://gw:9119/hermes', req2),
    'http://gw:9119/hermes/api/profiles/sessions/sidebar',
  )
})

Deno.test('upstreamWsUrl: strips proxy target and tab-local login id', () => {
  const url = new URL(
    'ws://proxy:8787/api/ws?token=tok123&desktop_login=tab-1&target=' +
      encodeURIComponent('http://gw:9119'),
  )
  const upstream = upstreamWsUrl('http://gw:9119', url)
  assertStrictEquals(upstream.href, 'ws://gw:9119/api/ws?token=tok123')
})

Deno.test('upstreamWsUrl: ADR-0022 forwards client pathname (speak-stream)', () => {
  const url = new URL(
    'ws://proxy:8787/api/audio/speak-stream?token=tok123&target=' +
      encodeURIComponent('http://gw:9119'),
  )
  const upstream = upstreamWsUrl('http://gw:9119', url)
  assertStrictEquals(upstream.href, 'ws://gw:9119/api/audio/speak-stream?token=tok123')
})

Deno.test('upstreamWsUrl: preserves gateway prefix path on custom pathname', () => {
  const url = new URL(
    'ws://proxy:8787/api/audio/speak-stream?target=' +
      encodeURIComponent('http://gw:9119/hermes'),
  )
  const upstream = upstreamWsUrl('http://gw:9119/hermes', url)
  assertStrictEquals(upstream.href, 'ws://gw:9119/hermes/api/audio/speak-stream')
})

Deno.test(
  'mediaStreamUpstreamRequest: builds gateway /api/files/stream with media headers only',
  () => {
    const source = new Headers({
      range: 'bytes=0-1023',
      'if-range': 'etag-1',
      accept: 'audio/webm',
      'x-hermes-target': 'http://danger:1', // must NOT leak
      cookie: 'secret=1', // must NOT leak
    })
    const req = mediaStreamUpstreamRequest(
      'http://gw:9119/',
      '/tmp/a b.ogg',
      'reviewer',
      source,
      'chat-1',
    )
    assertStrictEquals(req.method, 'GET')
    assertStrictEquals(
      req.url,
      'http://gw:9119/api/files/stream?path=%2Ftmp%2Fa+b.ogg&profile=reviewer&session_id=chat-1',
    )
    assertStrictEquals(req.headers.get('range'), 'bytes=0-1023')
    assertStrictEquals(req.headers.get('if-range'), 'etag-1')
    assertStrictEquals(req.headers.get('accept'), 'audio/webm')
    assertStrictEquals(req.headers.has('x-hermes-target'), false)
    assertStrictEquals(req.headers.has('cookie'), false)
  },
)
